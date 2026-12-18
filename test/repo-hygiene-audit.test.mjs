import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  HYGIENE_SEVERITIES,
  auditWorkspaceHygiene,
  collectGitChangedFiles,
  formatHygieneFindings,
  hasGitRemote,
  loadProjectHygieneConfig
} from '../src/core/repo-hygiene-audit.mjs';
import { runHygieneAuditCli } from '../src/cli/hygiene-audit-cli.mjs';
import {
  collectReviewHygieneSummary,
  evaluateRepoHygieneCommitGate,
  extractGitCommitWorkspace,
  inspectGitCommitTargets,
  resolveHygieneAuditCliPath
} from '../src/modules/quota-guard/repo-hygiene-guard.mjs';
import { isGitCommitCommand } from '../src/modules/quota-guard/daily-review-guard.mjs';
import { readEvents } from '../src/core/events.mjs';
import { sanitizeSettings } from '../src/core/settings.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-hygiene-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir, { initialCommit = true, remoteUrl = '' } = {}) {
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
  if (remoteUrl) {
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remoteUrl], { stdio: 'ignore' });
  }
  if (initialCommit) {
    writeFileSync(join(dir, '.gitkeep'), '', 'utf8');
    execFileSync('git', ['-C', dir, 'add', '.gitkeep'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  }
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('规则 (a)-(e): secret_token、conversation_uri、bidi_control_char、json_utf8_bom、skill_frontmatter_invalid 正反用例', () => {
  const ws = makeTempDir('tg-hygiene-block-');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'skills', 'bad-no-open'), { recursive: true });
  mkdirSync(join(ws, 'skills', 'bad-unclosed'), { recursive: true });
  mkdirSync(join(ws, 'skills', 'bad-missing-desc'), { recursive: true });
  mkdirSync(join(ws, 'skills', 'good-single'), { recursive: true });
  mkdirSync(join(ws, 'skills', 'good-multiline'), { recursive: true });

  // 动态拼接测试凭据与会话 URI，确保测试源码自身不触发静态规则
  const realGh = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');
  const realPat = ['github_pat', '11ABCDEFG_012345678901234567890123456789'].join('_');
  const realAiza = ['AIza', 'SyDaB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV'].join('');
  const realSk = ['sk', 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('-');
  const realPem = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const exGh = ['ghp', 'EXAMPLE12345678901234567890'].join('_');
  const dummySk = ['sk', 'DUMMY000000000000000000000000'].join('-');
  const fakeAiza = ['AIza', 'FAKE1234567890123456789012345678901'].join('');
  const zeroPem = ['-----BEGIN ', 'PRIVATE KEY----- PLACEHOLDER'].join('');

  writeFileSync(join(ws, 'src', 'secrets.txt'), [
    `token1 = "${realGh}"`,
    `token2 = "${realPat}"`,
    `token3 = "${realAiza}"`,
    `token4 = "${realSk}"`,
    realPem,
    `sample1 = "${exGh}"`,
    `sample2 = "${dummySk}"`,
    `sample3 = "${fakeAiza}"`,
    `sample4 = "XXXX_${'sk-' + '123456789012345678901234'}"`,
    zeroPem
  ].join('\n'), 'utf8');

  const realConv = 'conversation://' + 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
  const zeroConv = 'conversation://' + '00000000-0000-0000-0000-000000000000';
  writeFileSync(join(ws, 'src', 'conv.md'), [
    `[bad link](${realConv})`,
    'const re = /conversation:\\/\\/[0-9a-f-]{8,}/;',
    'const re2 = new RegExp("conversation://abcdef12");',
    `sample = "${zeroConv}"`,
    `example = "EXAMPLE ${realConv}"`
  ].join('\n'), 'utf8');

  const bidiChar = '\u202E';
  writeFileSync(join(ws, 'src', 'bidi.js'), [
    'const clean = "normal";',
    `const evil = "abc${bidiChar}def";`
  ].join('\n'), 'utf8');

  // JSON with BOM vs without BOM
  const bomBuf = Buffer.from([0xEF, 0xBB, 0xBF]);
  writeFileSync(join(ws, 'src', 'bad.json'), Buffer.concat([bomBuf, Buffer.from('{"a":1}\n', 'utf8')]));
  writeFileSync(join(ws, 'src', 'good.json'), '{"a":1}\n', 'utf8');

  // SKILL.md 多种形态
  writeFileSync(join(ws, 'skills', 'bad-no-open', 'SKILL.md'), '# Missing frontmatter\n', 'utf8');
  writeFileSync(join(ws, 'skills', 'bad-unclosed', 'SKILL.md'), '---\nname: unclosed\ndescription: hi\n', 'utf8');
  writeFileSync(join(ws, 'skills', 'bad-missing-desc', 'SKILL.md'), '---\nname: missing-desc\ndescription: ""\n---\nbody\n', 'utf8');
  writeFileSync(join(ws, 'skills', 'good-single', 'SKILL.md'), '---\nname: good-single\ndescription: 合法单行描述\n---\nbody\n', 'utf8');
  writeFileSync(join(ws, 'skills', 'good-multiline', 'SKILL.md'), '---\nname: good-multiline\ndescription: >-\n  合法多行描述\n---\nbody\n', 'utf8');

  const report = auditWorkspaceHygiene([
    'src/secrets.txt',
    'src/conv.md',
    'src/bidi.js',
    'src/bad.json',
    'src/good.json',
    'skills/bad-no-open/SKILL.md',
    'skills/bad-unclosed/SKILL.md',
    'skills/bad-missing-desc/SKILL.md',
    'skills/good-single/SKILL.md',
    'skills/good-multiline/SKILL.md'
  ], { workspaceRoot: ws, hasRemote: false });

  const secretsFindings = report.findings.filter((f) => f.code === 'secret_token');
  assert.equal(secretsFindings.length, 5, '仅 5 条真实凭据应命中，示例串必须全数豁免');
  assert.deepEqual(secretsFindings.map((f) => f.line), [1, 2, 3, 4, 5]);
  assert.ok(secretsFindings.every((f) => f.severity === HYGIENE_SEVERITIES.BLOCK));
  assert.equal(secretsFindings[0].snippet.includes(realGh), false, 'snippet 必须对凭据脱敏');

  const convFindings = report.findings.filter((f) => f.code === 'conversation_uri');
  assert.equal(convFindings.length, 1);
  assert.equal(convFindings[0].line, 1);
  assert.equal(convFindings[0].severity, HYGIENE_SEVERITIES.BLOCK);

  const bidiFindings = report.findings.filter((f) => f.code === 'bidi_control_char');
  assert.equal(bidiFindings.length, 1);
  assert.equal(bidiFindings[0].line, 2);
  assert.match(bidiFindings[0].snippet, /\[U\+202E\]/);

  const bomFindings = report.findings.filter((f) => f.code === 'json_utf8_bom');
  assert.equal(bomFindings.length, 1);
  assert.equal(bomFindings[0].file, 'src/bad.json');

  const skillFindings = report.findings.filter((f) => f.code === 'skill_frontmatter_invalid');
  assert.deepEqual(
    skillFindings.map((f) => f.file).sort(),
    [
      'skills/bad-missing-desc/SKILL.md',
      'skills/bad-no-open/SKILL.md',
      'skills/bad-unclosed/SKILL.md'
    ]
  );
});

test('规则 (f): personal_abs_path 在 remote_only 有/无 remote 差异、always/warn_only 策略与三类严格豁免', () => {
  const ws = makeTempDir('tg-hygiene-path-');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'test'), { recursive: true });
  mkdirSync(join(ws, 'tests'), { recursive: true });
  mkdirSync(join(ws, '__tests__'), { recursive: true });
  mkdirSync(join(ws, 'fixtures'), { recursive: true });

  const winReal = 'C:\\Users\\' + 'linhao_real\\proj\\a.txt';
  const winSlashReal = 'C:/Users/' + 'linhao_real/proj/b.txt';
  const macReal = '/Users/' + 'linhao_real/proj/c.txt';
  const linuxReal = '/home/' + 'linhao_real/proj/d.txt';

  writeFileSync(join(ws, 'src', 'real-paths.txt'), [
    `a = "${winReal}"`,
    `b = "${winSlashReal}"`,
    `c = "${macReal}"`,
    `d = "${linuxReal}"`
  ].join('\n'), 'utf8');

  writeFileSync(join(ws, 'src', 'placeholders.txt'), [
    'C:\\Users\\<user>\\a.txt',
    'C:\\Users\\<username>\\a.txt',
    'C:\\Users\\<name>\\a.txt',
    'C:\\Users\\${USER}\\a.txt',
    '/home/${USER}/a.txt',
    '/Users/{username}/a.txt',
    'C:/Users/user/a.txt',
    'C:/Users/username/a.txt',
    '/Users/alice/a.txt',
    '/Users/bob/a.txt',
    '/home/example/a.txt',
    '/home/yourname/a.txt',
    '/home/runner/work/a.txt',
    '/home/vscode/a.txt',
    '/home/admin/a.txt',
    '/home/test/a.txt',
    '/home/xxx/a.txt',
    '/home/dev/a.txt',
    '/home/foo/a.txt',
    '/home/bar/a.txt',
    'https://example.com/home/linhao_real/page'
  ].join('\n'), 'utf8');

  writeFileSync(join(ws, 'test', 't1.mjs'), `const p = "${winReal}";\n`, 'utf8');
  writeFileSync(join(ws, 'tests', 't2.mjs'), `const p = "${macReal}";\n`, 'utf8');
  writeFileSync(join(ws, '__tests__', 't3.mjs'), `const p = "${linuxReal}";\n`, 'utf8');
  writeFileSync(join(ws, 'fixtures', 't4.txt'), `p=${winSlashReal}\n`, 'utf8');
  writeFileSync(join(ws, 'src', 'helper.test.mjs'), `const p = "${winReal}";\n`, 'utf8');

  const allFiles = [
    'src/real-paths.txt',
    'src/placeholders.txt',
    'test/t1.mjs',
    'tests/t2.mjs',
    '__tests__/t3.mjs',
    'fixtures/t4.txt',
    'src/helper.test.mjs'
  ];

  // 1) remote_only + hasRemote=false -> warn
  const noRemoteReport = auditWorkspaceHygiene(allFiles, { workspaceRoot: ws, hasRemote: false });
  assert.equal(noRemoteReport.findings.length, 4);
  assert.equal(noRemoteReport.warnCount, 4);
  assert.equal(noRemoteReport.blockCount, 0);
  assert.ok(noRemoteReport.findings.every((f) => f.code === 'personal_abs_path' && f.severity === 'warn'));

  // 2) remote_only + real git remote -> block
  initGitRepo(ws, { initialCommit: true, remoteUrl: 'https://example.com/demo/repo.git' });
  assert.equal(hasGitRemote(ws), true);
  const withRemoteReport = auditWorkspaceHygiene(allFiles, { workspaceRoot: ws });
  assert.equal(withRemoteReport.hasRemote, true);
  assert.equal(withRemoteReport.blockCount, 4);
  assert.equal(withRemoteReport.warnCount, 0);

  // 3) always / warn_only 显式策略覆盖
  const warnOnlyReport = auditWorkspaceHygiene(['src/real-paths.txt'], {
    workspaceRoot: ws,
    hasRemote: true,
    settings: sanitizeSettings({ modules: { quotaGuard: { repoHygiene: { blockPersonalPaths: 'warn_only' } } } })
  });
  assert.equal(warnOnlyReport.warnCount, 4);
  assert.equal(warnOnlyReport.blockCount, 0);

  const alwaysReport = auditWorkspaceHygiene(['src/real-paths.txt'], {
    workspaceRoot: ws,
    hasRemote: false,
    settings: sanitizeSettings({ modules: { quotaGuard: { repoHygiene: { blockPersonalPaths: 'always' } } } })
  });
  assert.equal(alwaysReport.blockCount, 4);

  // 4) 工作区本身位于 .claude / .gemini / .codex / .cursor 目录内 -> 豁免
  const personalWs = join(ws, '.claude', 'custom-ws');
  mkdirSync(join(personalWs, 'src'), { recursive: true });
  writeFileSync(join(personalWs, 'src', 'cfg.txt'), `path=${winReal}\n`, 'utf8');
  const personalWsReport = auditWorkspaceHygiene(['src/cfg.txt'], {
    workspaceRoot: personalWs,
    hasRemote: true
  });
  assert.equal(personalWsReport.findings.length, 0);
});

test('规则 (g)-(i): ps1_missing_bom、rule_size_exceeded、broken_markdown_link 正反用例', () => {
  const ws = makeTempDir('tg-hygiene-warn-');
  mkdirSync(join(ws, 'scripts'), { recursive: true });
  mkdirSync(join(ws, 'rules'), { recursive: true });
  mkdirSync(join(ws, '.agents', 'rules'), { recursive: true });
  mkdirSync(join(ws, 'skills', 'demo'), { recursive: true });
  mkdirSync(join(ws, 'docs'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  // (g) ps1_missing_bom
  writeFileSync(join(ws, 'scripts', 'cn-no-bom.ps1'), 'Write-Output "中文日志"\n', 'utf8');
  writeFileSync(
    join(ws, 'scripts', 'cn-with-bom.ps1'),
    Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('Write-Output "中文正常"\n', 'utf8')])
  );
  writeFileSync(join(ws, 'scripts', 'ascii.ps1'), 'Write-Output "English only"\n', 'utf8');

  // (h) rule_size_exceeded
  writeFileSync(join(ws, 'AGENTS.md'), 'a'.repeat(200), 'utf8');
  writeFileSync(join(ws, 'rules', 'big.md'), 'b'.repeat(400), 'utf8');
  writeFileSync(join(ws, '.agents', 'rules', 'small.md'), 'ok\n', 'utf8');
  writeFileSync(join(ws, 'docs', 'large-doc.md'), 'c'.repeat(500), 'utf8');

  // (i) broken_markdown_link
  writeFileSync(join(ws, 'src', 'real.mjs'), 'export const x = 1;\n', 'utf8');
  writeFileSync(join(ws, 'docs', 'exists.md'), '# Exists\n', 'utf8');
  writeFileSync(join(ws, 'docs', 'guide.md'), [
    '# 文档',
    '[ok](./exists.md#top)',
    '[external](https://example.com/missing)',
    '[anchor](#section)',
    '[tmpl](./<lang>/doc.md)',
    '`[inline-example](./not-exist.md)`',
    '[broken](./missing-doc.md)',
    'docs 里反引号 `src/not-checked-in-docs.mjs` 不报错',
    '```md',
    '[fenced-broken](./also-ignored.md)',
    '```'
  ].join('\n'), 'utf8');

  writeFileSync(join(ws, 'skills', 'demo', 'SKILL.md'), [
    '---',
    'name: demo',
    'description: test link',
    '---',
    '有效文件：`src/real.mjs#L1-L1`',
    '章节锚点：`docs/exists.md#v0.18.3`',
    '通配跳过：`src/*.mjs`',
    '占位跳过：`skills/<name>/SKILL.md`',
    '无效引用：`src/ghost.mjs`',
    '```bash',
    'node `src/fenced-ghost.mjs`',
    '```'
  ].join('\n'), 'utf8');

  const warnOnlyRes = auditWorkspaceHygiene([
    'scripts/cn-no-bom.ps1',
    'scripts/cn-with-bom.ps1',
    'scripts/ascii.ps1',
    'AGENTS.md',
    'rules/big.md',
    '.agents/rules/small.md',
    'docs/large-doc.md',
    'docs/guide.md',
    'skills/demo/SKILL.md'
  ], {
    workspaceRoot: ws,
    hasRemote: false,
    projectConfig: {
      ignorePaths: [],
      noEmoji: false,
      hardBlockRuleSize: false,
      maxRuleWarnBytes: 150,
      maxRuleBlockBytes: 300,
      blockPersonalPaths: '',
      syncTokens: []
    }
  });

  const ps1Findings = warnOnlyRes.findings.filter((f) => f.code === 'ps1_missing_bom');
  assert.equal(ps1Findings.length, 1);
  assert.equal(ps1Findings[0].file, 'scripts/cn-no-bom.ps1');
  assert.equal(ps1Findings[0].severity, 'warn');

  const sizeFindings = warnOnlyRes.findings.filter((f) => f.code === 'rule_size_exceeded');
  assert.deepEqual(
    sizeFindings.map((f) => ({ file: f.file, severity: f.severity })),
    [
      { file: 'AGENTS.md', severity: 'warn' },
      { file: 'rules/big.md', severity: 'warn' }
    ]
  );

  const linkFindings = warnOnlyRes.findings.filter((f) => f.code === 'broken_markdown_link');
  assert.deepEqual(
    linkFindings.map((f) => ({ file: f.file, line: f.line })),
    [
      { file: 'docs/guide.md', line: 7 },
      { file: 'skills/demo/SKILL.md', line: 9 }
    ]
  );

  // hardBlockRuleSize === true 时，超 maxRuleBlockBytes 升级为 block
  const hardBlockRes = auditWorkspaceHygiene(['AGENTS.md', 'rules/big.md'], {
    workspaceRoot: ws,
    hasRemote: false,
    projectConfig: {
      ignorePaths: [],
      noEmoji: false,
      hardBlockRuleSize: true,
      maxRuleWarnBytes: 150,
      maxRuleBlockBytes: 300,
      blockPersonalPaths: '',
      syncTokens: []
    }
  });
  const bigRule = hardBlockRes.findings.find((f) => f.file === 'rules/big.md');
  const warnRule = hardBlockRes.findings.find((f) => f.file === 'AGENTS.md');
  assert.equal(bigRule?.severity, 'block');
  assert.equal(warnRule?.severity, 'warn');
});

test('规则 (j) 与过滤边界: .tiangong/hygiene.json 的 noEmoji、syncTokens、ignorePaths、二进制/超大/内置忽略及损坏配置 Fail-Open', () => {
  const ws = makeTempDir('tg-hygiene-cfg-');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(ws, 'dist'), { recursive: true });
  mkdirSync(join(ws, 'ignored'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  // 1) 损坏配置 Fail-Open
  writeFileSync(join(ws, '.tiangong', 'hygiene.json'), '{broken json', 'utf8');
  assert.equal(loadProjectHygieneConfig(ws), null);

  // 2) 正常 .tiangong/hygiene.json
  writeFileSync(join(ws, '.tiangong', 'hygiene.json'), JSON.stringify({
    ignorePaths: ['ignored/', '*.gen.txt'],
    noEmoji: true,
    syncTokens: [
      {
        name: 'version-sync',
        files: ['a.md', 'b.md', 'missing-optional.md'],
        tokens: ['SYNC_OK', 'V2'],
        severity: 'block'
      }
    ]
  }), 'utf8');

  const loaded = loadProjectHygieneConfig(ws);
  assert.ok(loaded);
  assert.equal(loaded.noEmoji, true);
  assert.equal(loaded.syncTokens.length, 1);

  const emoji = String.fromCodePoint(0x1F680);
  writeFileSync(join(ws, 'src', 'ui.txt'), `clean\nlaunch ${emoji}\n`, 'utf8');
  writeFileSync(join(ws, 'a.md'), 'SYNC_OK V2\n', 'utf8');
  writeFileSync(join(ws, 'b.md'), 'SYNC_OK only\n', 'utf8');
  writeFileSync(join(ws, 'ignored', 'skip.txt'), `${emoji}\n`, 'utf8');
  writeFileSync(join(ws, 'src', 'auto.gen.txt'), `${emoji}\n`, 'utf8');
  writeFileSync(join(ws, 'node_modules', 'pkg', 'bad.txt'), `${emoji}\n`, 'utf8');
  writeFileSync(join(ws, 'dist', 'bundle.txt'), `${emoji}\n`, 'utf8');
  writeFileSync(join(ws, 'package-lock.json'), `${emoji}\n`, 'utf8');
  writeFileSync(join(ws, 'src', 'huge.txt'), 'x'.repeat(1024 * 1024 + 10), 'utf8');
  writeFileSync(join(ws, 'src', 'bin.dat'), Buffer.from([0x01, 0x00, 0x02, 0x03]));

  const report = auditWorkspaceHygiene([
    'src/ui.txt',
    'a.md',
    'b.md',
    'ignored/skip.txt',
    'src/auto.gen.txt',
    'node_modules/pkg/bad.txt',
    'dist/bundle.txt',
    'package-lock.json',
    'src/huge.txt',
    'src/bin.dat',
    'src/nonexistent.txt'
  ], { workspaceRoot: ws, hasRemote: false });

  assert.equal(report.projectConfigLoaded, true);
  assert.deepEqual(report.scannedFiles.slice().sort(), ['a.md', 'b.md', 'src/ui.txt']);
  assert.equal(report.blockCount, 1);
  assert.equal(report.warnCount, 1);

  const syncFinding = report.findings.find((f) => f.code === 'sync_token_missing');
  assert.ok(syncFinding);
  assert.equal(syncFinding.file, 'b.md');
  assert.equal(syncFinding.severity, 'block');
  assert.match(syncFinding.snippet, /V2/);

  const emojiFinding = report.findings.find((f) => f.code === 'emoji_disallowed');
  assert.ok(emojiFinding);
  assert.equal(emojiFinding.file, 'src/ui.txt');
  assert.equal(emojiFinding.line, 2);

  // formatHygieneFindings: block 置顶、warn 在后
  const formatted = formatHygieneFindings(report, { maxItems: 8, includeWarnings: true });
  const lines = formatted.split('\n');
  assert.match(lines[0], /^-\s+\[block\]\s+b\.md:1/);
  assert.match(lines[1], /^-\s+\[warn\]\s+src\/ui\.txt:2/);

  // 全部同步后清零
  writeFileSync(join(ws, 'b.md'), 'SYNC_OK V2\n', 'utf8');
  const cleanSync = auditWorkspaceHygiene(['a.md', 'b.md'], { workspaceRoot: ws, hasRemote: false });
  assert.equal(cleanSync.findings.length, 0);
});

test('collectGitChangedFiles: 支持无 HEAD 新仓库、中文路径防转义与 stagedOnly 切换', () => {
  const ws = makeTempDir('tg-hygiene-git-');
  initGitRepo(ws, { initialCommit: false });
  mkdirSync(join(ws, 'docs'), { recursive: true });

  const cnPath = 'docs/中文指南.md';
  writeFileSync(join(ws, cnPath), '# 标题\n', 'utf8');
  writeFileSync(join(ws, 'untracked.txt'), 'hi\n', 'utf8');

  execFileSync('git', ['-C', ws, 'add', cnPath], { stdio: 'ignore' });
  const stagedRes = collectGitChangedFiles(ws, { stagedOnly: true });
  assert.equal(stagedRes.usedStaged, true);
  assert.deepEqual(stagedRes.files, [cnPath]);

  const allRes = collectGitChangedFiles(ws, { stagedOnly: false });
  assert.equal(allRes.usedStaged, false);
  assert.deepEqual(allRes.files.slice().sort(), ['docs/中文指南.md', 'untracked.txt']);
});

function commitFixture(initialCommit = true) {
  const ws = makeTempDir('tg-hygiene-commit-');
  initGitRepo(ws, { initialCommit, remoteUrl: 'https://example.invalid/demo.git' });
  mkdirSync(join(ws, '.tiangong'));
  const ctx = { settings: sanitizeSettings({}), dataDir: makeTempDir('tg-hygiene-state-') };
  const git = (...args) => execFileSync('git', ['-C', ws, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (name, text = '{}') => writeFileSync(join(ws, name), text + '\n');
  const bp = '.tiangong/swarm-blueprint.json';
  const dirty = JSON.stringify({ workspaceRoot: ['C:', 'Users', 'tester_34', 'repo'].join('/') });
  let seq = 0;
  const check = (cmd, blockedFile = '', Cwd = '') => {
    const result = evaluateRepoHygieneCommitGate(
      { conversationId: `c-scope-${++seq}`, workspacePaths: [ws], lastUserInput: '提交' },
      { CommandLine: cmd, Cwd }, ctx
    );
    if (!blockedFile) assert.equal(result, null, `${cmd} 不应包含无关文件：${result?.reason}`);
    else {
      assert.equal(result?.decision, 'deny', cmd);
      assert.ok(result.reason.includes(blockedFile + ':1'), `${cmd} 应命中 ${blockedFile}：${result.reason}`);
    }
  };
  return { ws, git, write, check, bp, dirty };
}

test('提交范围：空暂存区、指定源码和 -a 不收录未跟踪蓝图；显式添加与全量添加仍拦截', () => {
  const { git, write, check, bp, dirty } = commitFixture(false);
  write(bp, dirty);
  write('src.txt');
  check('git commit -m test');
  check('git add src.txt && git commit -m test');
  check(`git add ${bp} && git commit -m test`, bp);
  check('git add -A && git commit -m test', bp);
  check('git add -u && git commit -m test');
  check('git add . && git commit -m test', bp);
  check('git add . && git commit -m test -- src.txt');
  check(`git add . && git commit -m test -- ${bp}`, bp);
  check('git add -A -- . ":(exclude).tiangong/**" && git commit -m test');
  check('git add --dry-run . && git commit -m test');
  assert.equal(git('ls-files', '--stage'), '', '门禁不能写入真实索引');
  git('add', 'src.txt');
  check('git commit -m test');
  check('git commit -am test');
  check('git commit -m test -- src.txt');
  git('add', bp);
  check('git commit -m test', bp);
  check('git commit -m test -- src.txt');
  check('git commit --include src.txt -m test', bp);
});

test('提交版本：同名工作区内容不能代替暂存内容，文件删除后仍查暂存对象，CLI 与门禁一致', () => {
  const { ws, git, write, check, bp, dirty } = commitFixture();
  const cli = (cwd = ws) => spawnSync(process.execPath, [resolve('src/cli/hygiene-audit-cli.mjs'), '--workspace', cwd, '--staged', '--text'], { encoding: 'utf8' });
  write(bp, dirty);
  git('add', bp);
  const before = git('ls-files', '--stage');
  write(bp);
  check('git commit -m test', bp);
  check('git commit -am test');
  check(`git add ${bp} && git commit -m test`);
  check('git commit -m test && git commit -am next', bp);
  rmSync(join(ws, bp));
  check('git commit -m test', bp);
  check('git commit -am test');
  const blocked = cli();
  assert.equal(blocked.status, 4, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /personal_abs_path/);
  assert.equal(cli(join(ws, '.tiangong')).status, 4);
  assert.equal(git('ls-files', '--stage'), before);
  write(bp);
  git('add', bp);
  write(bp, dirty);
  check('git commit -m test');
  check(`git add ${bp} && git commit -m test`, bp);
  check('git commit -am test', bp);
  check(`git commit -m test -- ${bp}`, bp);
  assert.equal(cli().status, 0);
});

test('路径选择：已跟踪蓝图、带空格中文、子目录、路径文件、嵌套外壳与跨仓 add', () => {
  const { ws, git, write, check, bp, dirty } = commitFixture();
  const name = '项目 方案.txt';
  write(bp); write(name); git('add', bp, name); git('commit', '-m', 'base');
  write(bp, dirty); write(name, 'clean');
  check(`git add "${name}" && git commit -m test`);
  check(`git commit -m test -- "${name}"`);
  check(`git commit -am test`, bp);
  check('git add -u && git commit -m test', bp);
  check(`git -C .tiangong add . && git commit -m test`, bp);
  check('git -C .tiangong commit -m test -- swarm-blueprint.json', bp);
  check('git commit -m test -- swarm-blueprint.json', bp, join(ws, '.tiangong'));
  check(`pwsh -Command "git add ${bp}" && git commit -m test`, bp);
  check(`git add ${bp} && pwsh -Command "git commit -m test"`, bp);
  check(`git add ${bp} && git commit -m test -- "${name}"`);
  const other = commitFixture();
  check(`git -C "${other.ws}" add . && git commit -m test`);
  write('paths', name);
  check('git add --pathspec-from-file=paths && git commit -m test');
  writeFileSync(join(ws, 'paths'), bp + '\0');
  check('git commit --pathspec-from-file paths --pathspec-file-nul -m test', bp);
  write(name, dirty);
  check(`git commit -m test -- "${name}"`, name);
});

test('暂存批读：分组同步不读未选文件或同名工作区，超大对象不影响其他文件', () => {
  const { ws, git, write, check } = commitFixture();
  write('a.md', 'SYNC_OK'); write('b.md', 'missing'); write('large.txt', 'a'.repeat(1024 * 1024 + 1));
  write('.tiangong/hygiene.json', JSON.stringify({ syncTokens: [
    { name: '同步', files: ['a.md', 'b.md'], tokens: ['SYNC_OK'], severity: 'block' }
  ] }));
  git('add', 'large.txt', 'a.md');
  write('a.md', 'missing');
  check('git commit -m test');
  git('add', 'a.md');
  write('a.md', 'SYNC_OK');
  check('git commit -m test', 'a.md');
  const { files, stagedBlobs } = collectGitChangedFiles(ws, { stagedOnly: true });
  const report = auditWorkspaceHygiene(files, { workspaceRoot: ws, stagedBlobs });
  assert.deepEqual(report.scannedFiles, ['a.md']);
  assert.deepEqual(report.findings.map(x => x.code), ['sync_token_missing']);
});

test('repo-hygiene-guard: extractGitCommitWorkspace、拦截、防死锁、开关/逃生口/子会话豁免与审查并轨', () => {
  const root = makeTempDir('tg-hygiene-guard-');
  const wsMain = join(root, 'ws-main');
  const wsTarget = join(root, 'ws-target');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(wsMain, { recursive: true });
  mkdirSync(wsTarget, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  initGitRepo(wsMain, { initialCommit: true });
  initGitRepo(wsTarget, { initialCommit: true });

  // 1) extractGitCommitWorkspace 解析 git -C / pwsh 包装 / 回退 payload
  assert.equal(
    extractGitCommitWorkspace(`git -C "${wsTarget}" commit -m "ship"`, { workspacePaths: [wsMain] }),
    resolve(wsTarget)
  );
  assert.equal(
    extractGitCommitWorkspace(`pwsh -Command "git -C '${wsTarget}' commit -m ship"`, { workspacePaths: [wsMain] }),
    resolve(wsTarget)
  );
  assert.equal(
    extractGitCommitWorkspace('git commit -m "ship"', { workspacePaths: [wsMain] }),
    resolve(wsMain)
  );

  // resolveHygieneAuditCliPath 应返回有效路径字符串
  assert.match(resolveHygieneAuditCliPath(), /hygiene-audit-cli\.mjs$/);

  const realSecret = ['ghp', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'].join('_');
  writeFileSync(join(wsTarget, 'leak.txt'), `secret=${realSecret}\n`, 'utf8');
  execFileSync('git', ['-C', wsTarget, 'add', 'leak.txt'], { stdio: 'ignore' });

  const settings = sanitizeSettings({
    modules: {
      quotaGuard: {
        repoHygiene: {
          enabled: true,
          commitGateEnabled: true,
          reviewAttachEnabled: true,
          maxInterceptsPerBatch: 1
        }
      }
    }
  });
  const ctx = { settings, dataDir, now: 1_766_200_000_000 };
  const commitArgs = { CommandLine: `git -C "${wsTarget}" commit -m "feat: add file"` };

  // 2) 非 commit 命令直接放行
  assert.equal(
    evaluateRepoHygieneCommitGate(
      { conversationId: 'c-hyg-0', workspacePaths: [wsMain], lastUserInput: 'check' },
      { CommandLine: `git -C "${wsTarget}" status` },
      ctx
    ),
    null
  );

  // 3) 关闭 commitGateEnabled 放行
  const disabledSettings = sanitizeSettings({
    modules: { quotaGuard: { repoHygiene: { commitGateEnabled: false } } }
  });
  assert.equal(
    evaluateRepoHygieneCommitGate(
      { conversationId: 'c-hyg-off', workspacePaths: [wsMain], lastUserInput: 'commit' },
      commitArgs,
      { ...ctx, settings: disabledSettings }
    ),
    null
  );

  // 4) 带 #skip-hygiene 逃生口放行
  assert.equal(
    evaluateRepoHygieneCommitGate(
      { conversationId: 'c-hyg-skip', workspacePaths: [wsMain], lastUserInput: '请直接提交 #skip-hygiene' },
      commitArgs,
      ctx
    ),
    null
  );

  // 5) 子会话与定时自动化豁免
  assert.equal(
    evaluateRepoHygieneCommitGate(
      { conversationId: 'c-hyg-child', workspacePaths: [wsMain], lastUserInput: 'commit' },
      commitArgs,
      ctx,
      { getHierarchy: () => ({ self: { isChild: true, isAutomation: false } }) }
    ),
    null
  );
  assert.equal(
    evaluateRepoHygieneCommitGate(
      { conversationId: 'c-hyg-auto', workspacePaths: [wsMain], lastUserInput: 'commit' },
      commitArgs,
      ctx,
      { getHierarchy: () => ({ self: { isChild: false, isAutomation: true } }) }
    ),
    null
  );

  // 6) 正常拦截第 1 次 + 写入事件审计 + 同指纹第 2 次防死锁自动放行
  const convId = 'c-hyg-main';
  const payload = { conversationId: convId, workspacePaths: [wsMain], lastUserInput: '提交代码' };
  const firstDeny = evaluateRepoHygieneCommitGate(payload, commitArgs, ctx);
  assert.ok(firstDeny);
  assert.equal(firstDeny.decision, 'deny');
  assert.match(firstDeny.reason, /leak\.txt:1/);
  assert.match(firstDeny.reason, /hygiene-audit-cli\.mjs/);
  assert.match(firstDeny.reason, /#skip-hygiene/);

  const events = readEvents({ dataDir, rule: 'repo_hygiene_before_commit' });
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'deny');

  const secondPass = evaluateRepoHygieneCommitGate(payload, commitArgs, { ...ctx, now: ctx.now + 100 });
  assert.equal(secondPass, null, '同批次相同阻塞指纹达到 maxInterceptsPerBatch=1 后必须防死锁放行');

  // 7) collectReviewHygieneSummary 并轨摘要与开关/逃生口验证
  const summaryText = collectReviewHygieneSummary(['leak.txt'], {
    workspacePaths: [wsTarget],
    lastUserInput: '审查代码'
  }, ctx);
  assert.match(summaryText, /leak\.txt:1/);
  assert.match(summaryText, /secret_token/);

  assert.equal(
    collectReviewHygieneSummary(['leak.txt'], {
      workspacePaths: [wsTarget],
      lastUserInput: '跳过 #skip-hygiene'
    }, ctx),
    ''
  );
  const noAttachSettings = sanitizeSettings({
    modules: { quotaGuard: { repoHygiene: { reviewAttachEnabled: false } } }
  });
  assert.equal(
    collectReviewHygieneSummary(['leak.txt'], {
      workspacePaths: [wsTarget],
      lastUserInput: '审查代码'
    }, { ...ctx, settings: noAttachSettings }),
    ''
  );
});

test('hygiene-audit-cli: 端到端验证退出码 0 / 2 / 3 / 4、--staged、--git-diff、--text 与 --json', async () => {
  const ws = makeTempDir('tg-hygiene-cli-');
  initGitRepo(ws, { initialCommit: true });
  mkdirSync(join(ws, 'scripts'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  const cliEntry = resolve(process.cwd(), 'src/cli/hygiene-audit-cli.mjs');

  // 1) 参数错误 -> 退出码 2
  let usageOut = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    usageOut += String(chunk);
    return true;
  };
  let usageCode;
  try {
    usageCode = await runHygieneAuditCli(['--unknown-flag']);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(usageCode, 2);
  assert.match(usageOut, /用法：/);

  // 2) 干净文件 -> 退出码 0 (outcome='ok')
  writeFileSync(join(ws, 'src', 'clean.mjs'), 'export const ok = 1;\n', 'utf8');
  const okProc = spawnSync(process.execPath, [cliEntry, '--workspace', ws, '--files', 'src/clean.mjs', '--json'], {
    encoding: 'utf8'
  });
  assert.equal(okProc.status, 0);
  const okJson = JSON.parse(okProc.stdout);
  assert.equal(okJson.exitCode, 0);
  assert.equal(okJson.outcome, 'ok');
  assert.equal(okJson.ok, true);

  // 3) 仅 warn -> 退出码 3 (outcome='warn')
  writeFileSync(join(ws, 'scripts', 'warn.ps1'), 'Write-Output "中文提示"\n', 'utf8');
  const warnProc = spawnSync(process.execPath, [cliEntry, '--workspace', ws, '--git-diff', '--json'], {
    encoding: 'utf8'
  });
  assert.equal(warnProc.status, 3);
  const warnJson = JSON.parse(warnProc.stdout);
  assert.equal(warnJson.exitCode, 3);
  assert.equal(warnJson.outcome, 'warn');
  assert.equal(warnJson.warnCount, 1);
  assert.equal(warnJson.blockCount, 0);

  // 4) 存在 block + warn -> --staged 与 --text 验证退出码 4 (outcome='blocked') 且 block 置顶、含 tg-done 尾行
  const realTok = ['sk', 'LiveKey1234567890abcdefghij'].join('-');
  writeFileSync(join(ws, 'src', 'bad.js'), `const k = "${realTok}";\n`, 'utf8');
  execFileSync('git', ['-C', ws, 'add', 'src/bad.js', 'scripts/warn.ps1'], { stdio: 'ignore' });

  const blockProc = spawnSync(process.execPath, [cliEntry, '--workspace', ws, '--staged', '--text'], {
    encoding: 'utf8'
  });
  assert.equal(blockProc.status, 4);
  const textLines = blockProc.stdout.trim().split(/\r?\n/);
  assert.match(textLines[0], /^-\s+\[block\]\s+src\/bad\.js:1/);
  assert.match(textLines[1], /^-\s+\[warn\]\s+scripts\/warn\.ps1:1/);
  assert.match(textLines[textLines.length - 1], /^tg-done cli=hygiene-audit .*exit=4 outcome=blocked/);

  // 同批 --staged --json
  const blockJsonProc = spawnSync(process.execPath, [cliEntry, '--workspace', ws, '--staged', '--json'], {
    encoding: 'utf8'
  });
  assert.equal(blockJsonProc.status, 4);
  const blockJson = JSON.parse(blockJsonProc.stdout);
  assert.equal(blockJson.exitCode, 4);
  assert.equal(blockJson.outcome, 'blocked');
  assert.equal(blockJson.ok, false);
  assert.equal(blockJson.blockCount, 1);
  assert.equal(blockJson.warnCount, 1);
});

test('R1 回归(C1/C2): syncTokens 防路径穿越/symlink 逃逸与无正则 O(m*n) ignorePaths 防 ReDoS', () => {
  const root = makeTempDir('tg-hygiene-r1-sec-');
  const ws = join(root, 'workspace');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  // C1: 工作区外秘密文件 + 非字符串脏值 + 可选 symlink 逃逸
  const outsidePath = join(root, 'outside-secret.txt');
  const superSecret = 'SUPER_SECRET_' + 'TOKEN_XYZ';
  writeFileSync(outsidePath, `${superSecret}\n`, 'utf8');
  writeFileSync(join(ws, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');

  const symlinkCandidate = join(ws, 'link-secret.txt');
  let symlinkCreated = false;
  try {
    symlinkSync(outsidePath, symlinkCandidate);
    symlinkCreated = true;
  } catch {
    // Windows 非管理员权限可能禁止 symlink，保留外层文件穿越回归即可
  }

  const probeFiles = ['../outside-secret.txt', outsidePath, 123, {}];
  if (symlinkCreated) probeFiles.push('link-secret.txt');

  writeFileSync(join(ws, '.tiangong', 'hygiene.json'), JSON.stringify({
    ignorePaths: [123, { bad: true }, 'ignored/'],
    syncTokens: [
      {
        name: 'probe',
        files: probeFiles,
        tokens: [superSecret, 'MISSING_TOK', 456, {}],
        severity: 'block'
      }
    ]
  }), 'utf8');

  const cfg = loadProjectHygieneConfig(ws);
  assert.ok(cfg);
  assert.deepEqual(cfg.ignorePaths, ['ignored/']);
  assert.deepEqual(
    cfg.syncTokens.map((g) => g.files).flat(),
    symlinkCreated ? ['link-secret.txt'] : [],
    '工作区外路径与非字符串脏值应被 loadProjectHygieneConfig 过滤'
  );

  // 通过 .tiangong/hygiene.json 加载与直接传 opts.projectConfig 均不得读取工作区外文件或 symlink 逃逸目标
  const cfgProbeReport = auditWorkspaceHygiene(['src/app.mjs'], {
    workspaceRoot: ws,
    hasRemote: false
  });
  assert.equal(
    cfgProbeReport.findings.filter((f) => f.code === 'sync_token_missing').length,
    0,
    'C1: 从 .tiangong/hygiene.json 加载时不得读取工作区外路径或 symlink 逃逸目标'
  );

  // 即使绕过 loadProjectHygieneConfig 直接传 opts.projectConfig，checkSyncTokens 也必须拦截越界读取
  const directProbeReport = auditWorkspaceHygiene(['src/app.mjs'], {
    workspaceRoot: ws,
    hasRemote: false,
    projectConfig: {
      ignorePaths: [],
      noEmoji: false,
      hardBlockRuleSize: false,
      blockPersonalPaths: '',
      syncTokens: [
        {
          name: 'direct-probe',
          files: probeFiles,
          tokens: [superSecret, 'MISSING_TOK'],
          severity: 'block'
        }
      ]
    }
  });
  assert.equal(
    directProbeReport.findings.filter((f) => f.code === 'sync_token_missing').length,
    0,
    'C1: syncTokens 不得读取工作区外路径或 symlink 逃逸目标'
  );

  // C2: 嵌套 **/ 与重复量化通配符在 26 层深路径与 200 字符重复名上保持确定性 O(m*n) 耗时 < 50ms
  const deepSegs = Array.from({ length: 26 }, (_, i) => `d${i}`).join('/');
  const deepSkipRel = `${deepSegs}/nope.js`;
  const deepKeepRel = `${deepSegs}/z.txt`;
  const repeatHitRel = `src/${'a'.repeat(200)}b`;
  const repeatKeepRel = `src/${'a'.repeat(200)}c`;

  mkdirSync(join(ws, deepSegs), { recursive: true });
  writeFileSync(join(ws, deepSkipRel), 'skip\n', 'utf8');
  writeFileSync(join(ws, deepKeepRel), 'keep\n', 'utf8');
  writeFileSync(join(ws, repeatHitRel), 'skip\n', 'utf8');
  writeFileSync(join(ws, repeatKeepRel), 'keep\n', 'utf8');

  const t0 = performance.now();
  const globReport = auditWorkspaceHygiene([deepSkipRel, deepKeepRel, repeatHitRel, repeatKeepRel], {
    workspaceRoot: ws,
    hasRemote: false,
    projectConfig: {
      ignorePaths: ['**/**/**/**/**/**/**/**/**/**/**/**/nope.js', 'a*a*a*a*a*a*a*a*a*a*b'],
      noEmoji: false,
      hardBlockRuleSize: false,
      blockPersonalPaths: '',
      syncTokens: []
    }
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `C2: ReDoS 防护扫描耗时应远低于 50ms，实际 ${elapsedMs.toFixed(2)}ms`);
  assert.deepEqual(globReport.scannedFiles.slice().sort(), [deepKeepRel, repeatKeepRel].sort());
});

test('R1 回归(M2/m3): secret_token 仅局部紧邻占位豁免、personal_abs_path 冒号不重报与 .. 开头合法文件名不误判', () => {
  const root = makeTempDir('tg-hygiene-r1-rules-');
  // 故意放在含 release/ 的父目录下，验证 m3 不会回退为绝对路径从而命中内置忽略段 release
  const ws = join(root, 'release', 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });

  const realSk = ['sk', 'LiveRealKey1234567890abcdef'].join('-');
  const realGh = ['ghp', 'LiveRealToken1234567890abcd'].join('_');
  const suffixPlaceholderSk = `${['sk', '1234567890abcdef12345678'].join('-')}_EXAMPLE`;

  writeFileSync(join(ws, 'src', 'inline-secrets.js'), [
    `const r = fetch("https://example.com/v1", { headers: { Authorization: "Bearer ${realSk}" } });`,
    `const placeholder = process.env.GH_TOKEN || "${realGh}";`,
    `const exemptSuffix = "${suffixPlaceholderSk}";`
  ].join('\n'), 'utf8');

  const colonWinPath = ['foo:C:/Users/', 'realperson/proj/a.txt'].join('');
  writeFileSync(join(ws, 'src', 'colon-path.txt'), `ref=${colonWinPath}\n`, 'utf8');

  const dotRootAbs = join(ws, '..dotroot.md');
  const realConv = 'conversation://' + 'deadbeef-1234-5678-90ab-cdef12345678';
  writeFileSync(dotRootAbs, `ref=${realConv}\n`, 'utf8');

  const report = auditWorkspaceHygiene([
    'src/inline-secrets.js',
    'src/colon-path.txt',
    dotRootAbs
  ], { workspaceRoot: ws, hasRemote: true });

  const secFindings = report.findings.filter((f) => f.code === 'secret_token');
  assert.deepEqual(
    secFindings.map((f) => ({ line: f.line, severity: f.severity })),
    [
      { line: 1, severity: 'block' },
      { line: 2, severity: 'block' }
    ],
    'M2: example.com 与 placeholder 变量名同行不得豁免真实密钥，紧邻后缀 _EXAMPLE 仍豁免'
  );

  const colonFindings = report.findings.filter((f) => f.file === 'src/colon-path.txt' && f.code === 'personal_abs_path');
  assert.equal(colonFindings.length, 1, 'm3: foo:C:/Users/... 不得重复报 2 条 personal_abs_path');

  assert.ok(report.scannedFiles.includes('..dotroot.md'), 'm3: 根目录 ..dotroot.md 必须归一化为相对路径参与扫描');
  const dotRootConv = report.findings.find((f) => f.file === '..dotroot.md' && f.code === 'conversation_uri');
  assert.ok(dotRootConv, 'm3: ..dotroot.md 内高危缺陷必须正常检出');

  const summary = collectReviewHygieneSummary(['..dotroot.md'], {
    workspacePaths: [ws],
    lastUserInput: '审查'
  }, {
    settings: sanitizeSettings({ modules: { quotaGuard: { repoHygiene: { enabled: true, reviewAttachEnabled: true } } } })
  });
  assert.match(summary, /\.\.dotroot\.md:1.*conversation_uri/);

  // 工作区外路径（哪怕含违规内容）不得在 collectReviewHygieneSummary 中回退归入 defaultRoot
  const outsideConvFile = join(root, 'outside-leak.md');
  writeFileSync(outsideConvFile, `ref=${realConv}\n`, 'utf8');
  const outsideSummary = collectReviewHygieneSummary([outsideConvFile], {
    workspacePaths: [ws],
    lastUserInput: '审查'
  }, {
    settings: sanitizeSettings({ modules: { quotaGuard: { repoHygiene: { enabled: true, reviewAttachEnabled: true } } } })
  });
  assert.equal(outsideSummary, '');
});

test('R1 回归(M1/M4): git commit -am / git add && git commit / 路径提交不漏检，多 -C / cd /d / cd - / pushd / 无外层引号空格路径全拦截', () => {
  const root = makeTempDir('tg-hygiene-r1-guard-');
  const wsMain = join(root, 'ws-main');
  const repo3 = join(root, 'repo3');
  const spaceRepo = join(root, 'my space repo');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(wsMain, { recursive: true });
  mkdirSync(repo3, { recursive: true });
  mkdirSync(spaceRepo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  initGitRepo(wsMain, { initialCommit: true });
  initGitRepo(repo3, { initialCommit: true });
  initGitRepo(spaceRepo, { initialCommit: true });

  const realGh = ['ghp', 'M1RealToken9876543210abcdef'].join('_');

  // M1: wsMain 暂存干净 a.txt，未暂存 b.txt 含真实凭据
  writeFileSync(join(wsMain, 'a.txt'), 'clean v1\n', 'utf8');
  writeFileSync(join(wsMain, 'b.txt'), 'clean b v1\n', 'utf8');
  execFileSync('git', ['-C', wsMain, 'add', 'a.txt', 'b.txt'], { stdio: 'ignore' });
  execFileSync('git', ['-C', wsMain, 'commit', '-m', 'add a and b'], { stdio: 'ignore' });

  writeFileSync(join(wsMain, 'a.txt'), 'clean v2\n', 'utf8');
  execFileSync('git', ['-C', wsMain, 'add', 'a.txt'], { stdio: 'ignore' });
  writeFileSync(join(wsMain, 'b.txt'), `token=${realGh}\n`, 'utf8');

  const settings = sanitizeSettings({
    modules: { quotaGuard: { repoHygiene: { enabled: true, commitGateEnabled: true, maxInterceptsPerBatch: 1 } } }
  });
  const ctx = { settings, dataDir, now: 1_766_210_000_000 };

  // 纯 git commit -m "staged only"（仅提交已暂存干净 a.txt）必须放行
  assert.equal(
    evaluateRepoHygieneCommitGate(
      { conversationId: 'c-m1-pure', workspacePaths: [wsMain], lastUserInput: 'commit staged' },
      { CommandLine: 'git commit -m "staged only"' },
      ctx
    ),
    null,
    'M1: 纯 git commit -m 在暂存区非空时不得被无关未暂存文件误拦'
  );

  // R2-m1: 粘连值型短参 -m"fix" 不得被消息内的字母 i 误判为 -i，且不得吞掉紧随其后的 --dry-run
  for (const [idx, cmd] of [
    'git commit -m"fix"',
    'git commit -m"fix" --dry-run',
    'git commit -am"fix" --dry-run'
  ].entries()) {
    assert.equal(
      evaluateRepoHygieneCommitGate(
        { conversationId: `c-r2-m1-pass-${idx}`, workspacePaths: [wsMain], lastUserInput: 'commit' },
        { CommandLine: cmd },
        ctx
      ),
      null,
      `R2-m1: ${cmd} 必须放行`
    );
  }
  for (const [idx, cmd] of [
    'git commit -am"fix"',
    'git commit -m"fix" --all'
  ].entries()) {
    const deny = evaluateRepoHygieneCommitGate(
      { conversationId: `c-r2-m1-deny-${idx}`, workspacePaths: [wsMain], lastUserInput: 'commit' },
      { CommandLine: cmd },
      ctx
    );
    assert.ok(deny, `R2-m1: ${cmd} 必须拦截未暂存含密文件 b.txt`);
    assert.equal(deny.decision, 'deny');
    assert.match(deny.reason, /b\.txt:1/);
  }

  // git commit -am / git add b.txt && git commit / git commit b.txt -m / git commit -m -- b.txt 均须拦截 b.txt:1
  for (const [idx, cmd] of [
    'git commit -am "ship all"',
    'git add b.txt && git commit -m "ship b"',
    'git commit b.txt -m "ship b"',
    'git commit -m "ship b" -- b.txt'
  ].entries()) {
    const deny = evaluateRepoHygieneCommitGate(
      { conversationId: `c-m1-${idx}`, workspacePaths: [wsMain], lastUserInput: 'ship' },
      { CommandLine: cmd },
      ctx
    );
    assert.ok(deny, `M1: ${cmd} 必须触发提交拦截`);
    assert.equal(deny.decision, 'deny');
    assert.match(deny.reason, /b\.txt:1/);
    assert.match(deny.reason, /--git-diff/);
  }

  // M4: 四处解析缺陷回归（多 -C 累加、cmd /c "cd /d ..."、cd - / pushd / popd、无外层引号带空格路径 pwsh -Command）
  assert.equal(
    extractGitCommitWorkspace(`git -C "${root}" -C repo3 commit -m x`, { workspacePaths: [wsMain] }),
    resolve(repo3)
  );
  assert.equal(
    extractGitCommitWorkspace(`cmd /c "cd /d ${repo3} && git commit -m x"`, { workspacePaths: [wsMain] }),
    resolve(repo3)
  );
  assert.equal(
    extractGitCommitWorkspace('cd - && git commit -m x', { workspacePaths: [wsMain] }),
    resolve(wsMain)
  );
  assert.equal(
    extractGitCommitWorkspace('cd ../repo3 && cd - && git commit -m x', { workspacePaths: [wsMain] }),
    resolve(wsMain)
  );
  assert.equal(
    extractGitCommitWorkspace('pushd ../repo3 && git status && popd && git commit -m x', { workspacePaths: [wsMain] }),
    resolve(wsMain)
  );
  assert.equal(
    extractGitCommitWorkspace('pushd ../repo3 && git commit -m x', { workspacePaths: [wsMain] }),
    resolve(repo3)
  );

  const spacePwshCmd = `pwsh -Command git -C "${spaceRepo}" commit -m msg`;
  assert.equal(isGitCommitCommand(spacePwshCmd), true, 'M4: 无外层引号带空格路径 pwsh -Command 必须被 isGitCommitCommand 识别');
  assert.equal(
    extractGitCommitWorkspace(spacePwshCmd, { workspacePaths: [wsMain] }),
    resolve(spaceRepo)
  );

  // 真实仓库含密触发拦截验证
  writeFileSync(join(repo3, 'leak3.txt'), `secret=${realGh}\n`, 'utf8');
  execFileSync('git', ['-C', repo3, 'add', 'leak3.txt'], { stdio: 'ignore' });
  writeFileSync(join(spaceRepo, 'leak-space.txt'), `secret=${realGh}\n`, 'utf8');
  execFileSync('git', ['-C', spaceRepo, 'add', 'leak-space.txt'], { stdio: 'ignore' });

  const denyChainC = evaluateRepoHygieneCommitGate(
    { conversationId: 'c-m4-chain', workspacePaths: [wsMain], lastUserInput: 'commit' },
    { CommandLine: `git -C "${root}" -C repo3 commit -m x` },
    ctx
  );
  assert.equal(denyChainC?.decision, 'deny');
  assert.match(denyChainC.reason, /leak3\.txt:1/);

  const denyCmdCdD = evaluateRepoHygieneCommitGate(
    { conversationId: 'c-m4-cmdd', workspacePaths: [wsMain], lastUserInput: 'commit' },
    { CommandLine: `cmd /c "cd /d ${repo3} && git commit -m x"` },
    ctx
  );
  assert.equal(denyCmdCdD?.decision, 'deny');
  assert.match(denyCmdCdD.reason, /leak3\.txt:1/);

  const denySpacePwsh = evaluateRepoHygieneCommitGate(
    { conversationId: 'c-m4-space', workspacePaths: [wsMain], lastUserInput: 'commit' },
    { CommandLine: spacePwshCmd },
    ctx
  );
  assert.equal(denySpacePwsh?.decision, 'deny');
  assert.match(denySpacePwsh.reason, /leak-space\.txt:1/);
});

test('终审回归(Major-1): scanMarkdownLinks 线性 O(N) 防 ReDoS 且稳定检出 broken_markdown_link', () => {
  const ws = mkdtempSync(join(tmpdir(), 'tg-hygiene-major1-'));
  try {
    mkdirSync(join(ws, 'docs'), { recursive: true });
    writeFileSync(join(ws, 'docs', 'exists.md'), '# Exists\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'evil-open.md'), '['.repeat(120000) + '\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'evil-pair.md'), '[a]('.repeat(40000) + '\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'evil-close.md'), ']('.repeat(40000) + ')\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'normal.md'), '[ok](./exists.md)\n[broken](./missing.md)\n', 'utf8');

    for (const evilFile of ['docs/evil-open.md', 'docs/evil-pair.md', 'docs/evil-close.md']) {
      const t0 = performance.now();
      const single = auditWorkspaceHygiene([evilFile], { workspaceRoot: ws, hasRemote: false });
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 50, `Major-1: ${evilFile} 单次扫描耗时应 < 50ms，实际 ${elapsed.toFixed(2)}ms`);
      assert.equal(single.findings.filter((f) => f.code === 'broken_markdown_link').length, 0);
    }

    const tBatch = performance.now();
    const batch = auditWorkspaceHygiene([
      'docs/evil-open.md',
      'docs/evil-pair.md',
      'docs/evil-close.md',
      'docs/normal.md'
    ], { workspaceRoot: ws, hasRemote: false });
    const batchElapsed = performance.now() - tBatch;
    assert.ok(batchElapsed < 50, `Major-1: 批量扫描耗时应 < 50ms，实际 ${batchElapsed.toFixed(2)}ms`);

    const linkFindings = batch.findings.filter((f) => f.code === 'broken_markdown_link');
    assert.deepEqual(
      linkFindings.map((f) => ({ file: f.file, line: f.line })),
      [{ file: 'docs/normal.md', line: 2 }]
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('终审回归(Major-2): auditWorkspaceHygiene、loadProjectHygieneConfig 与 collectReviewHygieneSummary 防路径穿越与 symlink 逃逸', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-hygiene-major2-'));
  try {
    const ws = join(root, 'workspace');
    mkdirSync(join(ws, '.tiangong'), { recursive: true });
    mkdirSync(join(ws, 'docs'), { recursive: true });
    mkdirSync(join(ws, 'src'), { recursive: true });

    const realGh = ['ghp', 'Major2OutsideSecret12345678'].join('_');
    const outsideTxt = join(root, 'outside.txt');
    const outsideCfg = join(root, 'outside-hygiene.json');
    writeFileSync(outsideTxt, `secret=${realGh}\n`, 'utf8');
    writeFileSync(outsideCfg, JSON.stringify({ noEmoji: true }), 'utf8');
    writeFileSync(join(ws, 'docs', 'inside.md'), '[broken](./missing.md)\n', 'utf8');

    const symOutsideTxt = join(ws, 'sym-outside.txt');
    const symInsideMd = join(ws, 'sym-inside.md');
    const symCfg = join(ws, '.tiangong', 'hygiene.json');
    let symOutsideCreated = false;
    let symInsideCreated = false;
    let symCfgCreated = false;
    try {
      symlinkSync(outsideTxt, symOutsideTxt);
      symOutsideCreated = true;
    } catch {
      // 权限受限时跳过 symlink 构造
    }
    try {
      symlinkSync(join(ws, 'docs', 'inside.md'), symInsideMd);
      symInsideCreated = true;
    } catch {
      // 权限受限时跳过 symlink 构造
    }
    try {
      symlinkSync(outsideCfg, symCfg);
      symCfgCreated = true;
    } catch {
      // 权限受限时跳过 symlink 构造
    }

    if (symCfgCreated) {
      assert.equal(loadProjectHygieneConfig(ws), null, 'Major-2: .tiangong/hygiene.json 为外部 symlink 时必须拒绝加载');
    }

    const probeFiles = ['../outside.txt'];
    if (symOutsideCreated) probeFiles.push('sym-outside.txt');
    const escapeReport = auditWorkspaceHygiene(probeFiles, { workspaceRoot: ws, hasRemote: false });
    assert.deepEqual(escapeReport.scannedFiles, []);
    assert.deepEqual(escapeReport.findings, []);

    const normalizedInWs = auditWorkspaceHygiene(['src/../docs/inside.md'], { workspaceRoot: ws, hasRemote: false });
    assert.deepEqual(normalizedInWs.scannedFiles, ['docs/inside.md']);
    assert.equal(normalizedInWs.findings.filter((f) => f.code === 'broken_markdown_link').length, 1);

    if (symInsideCreated) {
      const internalSymReport = auditWorkspaceHygiene(['sym-inside.md'], { workspaceRoot: ws, hasRemote: false });
      assert.deepEqual(internalSymReport.scannedFiles, ['sym-inside.md']);
    }

    const singleFileNoWs = auditWorkspaceHygiene([outsideTxt], { hasRemote: false });
    assert.equal(singleFileNoWs.findings.filter((f) => f.code === 'secret_token').length, 1);

    const ctx = {
      settings: sanitizeSettings({
        modules: { quotaGuard: { repoHygiene: { enabled: true, reviewAttachEnabled: true } } }
      })
    };
    const relEscapeSummary = collectReviewHygieneSummary(['../outside.txt'], {
      workspacePaths: [ws],
      lastUserInput: '审查'
    }, ctx);
    assert.equal(relEscapeSummary, '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('终审回归(Major-3): inspectGitCommitTargets 与 evaluateRepoHygieneCommitGate 多仓全量检出与同仓去重合并', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-hygiene-major3-'));
  try {
    const cleanRepo = join(root, 'clean-repo');
    const dirtyRepo = join(root, 'dirty-repo');
    const dataDir = join(root, 'plugin_data');
    mkdirSync(cleanRepo, { recursive: true });
    mkdirSync(dirtyRepo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    initGitRepo(cleanRepo, { initialCommit: true });
    initGitRepo(dirtyRepo, { initialCommit: true });

    writeFileSync(join(dirtyRepo, 'clean-staged.txt'), 'ok\n', 'utf8');
    execFileSync('git', ['-C', dirtyRepo, 'add', 'clean-staged.txt'], { stdio: 'ignore' });
    const realGh = ['ghp', 'Major3MultiRepoToken123456'].join('_');
    writeFileSync(join(dirtyRepo, 'leak.txt'), `token=${realGh}\n`, 'utf8');
    execFileSync('git', ['-C', dirtyRepo, 'add', 'leak.txt'], { stdio: 'ignore' });

    const multiCmd = `git -C "${cleanRepo}" commit --allow-empty -m ok && git -C "${dirtyRepo}" commit -m leak`;
    const targets = inspectGitCommitTargets(multiCmd, cleanRepo);
    assert.equal(targets.length, 2);
    assert.equal(targets[0].repoPath, resolve(cleanRepo));
    assert.equal(targets[1].repoPath, resolve(dirtyRepo));

    const settings = sanitizeSettings({
      modules: { quotaGuard: { repoHygiene: { enabled: true, commitGateEnabled: true, maxInterceptsPerBatch: 1 } } }
    });
    const deny = evaluateRepoHygieneCommitGate(
      { conversationId: 'c-major3-multi', workspacePaths: [cleanRepo], lastUserInput: '提交双仓' },
      { CommandLine: multiCmd },
      { settings, dataDir, now: 1_766_300_000_000 }
    );
    assert.equal(deny?.decision, 'deny');
    assert.match(deny.reason, /leak\.txt:1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
