/**
 * 天工（TianGong）skill-audit-cli 与公共超长输出自动落盘原语单元测试
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSkillAuditCli } from '../src/cli/skill-audit-cli.mjs';
import { CLI_EXIT_CODES, emitCliOutputOrSpill } from '../src/core/cli-contract.mjs';

const tempDirs = [];
function makeTempDir(prefix = 'tg-skill-cli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSink() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); },
    text() { return buf; }
  };
}

test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('emitCliOutputOrSpill：<=9500B 直接内联，>9500B 自动落盘并输出 3 行指引与 tg-done', () => {
  const spillDir = makeTempDir('tg-spill-');
  const smallSink = makeSink();
  const smallRes = emitCliOutputOrSpill('hello\n', {
    cliName: 'skill-audit',
    spillDir,
    stream: smallSink,
    forceSpillCheck: true
  });
  assert.equal(smallRes.spilled, false);
  assert.equal(smallSink.text(), 'hello\n');

  const bigContent = 'A'.repeat(10200) + '\n';
  const bigSink = makeSink();
  const bigRes = emitCliOutputOrSpill(bigContent, {
    cliName: 'skill-audit',
    ext: 'txt',
    spillDir,
    stream: bigSink,
    forceSpillCheck: true,
    doneFields: { ok: true, exit: 0, outcome: 'ok' }
  });
  assert.equal(bigRes.spilled, true);
  assert.ok(existsSync(bigRes.filePath));
  assert.equal(readFileSync(bigRes.filePath, 'utf8'), bigContent);
  assert.match(bigSink.text(), /超过终端安全阈值/);
  assert.match(bigSink.text(), /tg-done cli=skill-audit .* spilled=true spillBytes=10201/);

  // --no-spill 强制内联
  const noSpillSink = makeSink();
  const noSpillRes = emitCliOutputOrSpill(bigContent, {
    cliName: 'skill-audit',
    spillDir,
    noSpill: true,
    stream: noSpillSink,
    forceSpillCheck: true
  });
  assert.equal(noSpillRes.spilled, false);
  assert.equal(noSpillSink.text(), bigContent);
});

test('runSkillAuditCli：默认 Fail-Open 退出 0，--strict-exit 返回分层退出码，--text 带 tg-done 尾行', async () => {
  const dir = makeTempDir();
  const badDir = join(dir, 'broken-skill');
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, 'SKILL.md'), '# Missing Frontmatter\n', 'utf8');

  // 默认 JSON + Fail-Open
  const jsonSink = makeSink();
  const codeDefault = await runSkillAuditCli(['--workspace', dir, dir], { stream: jsonSink });
  assert.equal(codeDefault, CLI_EXIT_CODES.OK);
  const parsed = JSON.parse(jsonSink.text());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.exitCode, CLI_EXIT_CODES.OK_WITH_WARNINGS);
  assert.ok(parsed.summary.high >= 1);

  // --strict-exit + --text
  const textSink = makeSink();
  const codeStrict = await runSkillAuditCli(['--workspace', dir, '--text', '--strict-exit', dir], { stream: textSink });
  assert.equal(codeStrict, CLI_EXIT_CODES.OK_WITH_WARNINGS);
  assert.match(textSink.text(), /tg-done cli=skill-audit ok=true exit=3 outcome=warnings/);

  // 参数错误 + --strict-exit
  const errSink = makeSink();
  const codeUsage = await runSkillAuditCli(['--unknown-flag', '--strict-exit'], { stream: errSink });
  assert.equal(codeUsage, CLI_EXIT_CODES.USAGE);
});

test('runSkillAuditCli：--text 超 9.5 KB 自动落盘且 --no-spill 内联；--json 始终输出合法完整 JSON', async () => {
  const dir = makeTempDir();
  const spillDir = makeTempDir('tg-cli-spill-');
  for (let i = 0; i < 40; i += 1) {
    const sDir = join(dir, `skill-${i}`);
    mkdirSync(sDir, { recursive: true });
    writeFileSync(join(sDir, 'SKILL.md'), [
      '---',
      `name: wrong-${i}`,
      `description: 技能 ${i} 缺少排除边界用于制造多条告警输出以测试超 9.5 KB 终端文本自动落盘保护`,
      '---',
      `# Skill ${i}`,
      `[断链](missing-${i}.md)`,
      ''
    ].join('\n'), 'utf8');
  }

  // --text 超 9.5 KB 自动落盘
  const spillSink = makeSink();
  const code = await runSkillAuditCli(['--workspace', dir, '--text', '--max-items', '80', dir], {
    stream: spillSink,
    spillDir,
    forceSpillCheck: true
  });
  assert.equal(code, CLI_EXIT_CODES.OK);
  assert.match(spillSink.text(), /spilled=true/);

  // --text + --no-spill 强制完整内联
  const textInlineSink = makeSink();
  await runSkillAuditCli(['--workspace', dir, '--text', '--no-spill', '--max-items', '80', dir], {
    stream: textInlineSink,
    spillDir,
    forceSpillCheck: true
  });
  assert.ok(Buffer.byteLength(textInlineSink.text(), 'utf8') > 9500);
  assert.doesNotMatch(textInlineSink.text(), /spilled=true/);

  // --json 即使超过 9.5 KB 仍必须保持完整可解析 JSON，不破坏下游 JSON.parse
  const jsonSink = makeSink();
  await runSkillAuditCli(['--workspace', dir, dir], {
    stream: jsonSink,
    spillDir,
    forceSpillCheck: true
  });
  assert.ok(Buffer.byteLength(jsonSink.text(), 'utf8') > 9500);
  const parsed = JSON.parse(jsonSink.text());
  assert.equal(parsed.scannedSkills.length, 40);
});
