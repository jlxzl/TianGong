/**
 * 天工（TianGong）技能静态体检与跨源查重核心单测
 * 零外部依赖，全部使用隔离临时目录，测试字符串动态拼接防触发仓库卫生误报
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SKILL_AUDIT_RULES,
  auditSkillPaths,
  formatSkillAuditFindings
} from '../src/core/skill-static-audit.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDirs = [];

function makeTempDir(prefix = 'tg-skill-audit-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root, dirName, content, opts = {}) {
  const skillDir = join(root, dirName);
  mkdirSync(skillDir, { recursive: true });
  const buf = opts.bom
    ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(content, 'utf8')])
    : Buffer.from(content, 'utf8');
  writeFileSync(join(skillDir, 'SKILL.md'), buf);
  for (const [rel, val] of Object.entries(opts.files || {})) {
    const target = join(skillDir, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, val, 'utf8');
  }
  return skillDir;
}

test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('规则元数据完整：每条规则均携带非空 keepWhen 与 dropWhen 复核契约', () => {
  assert.equal(SKILL_AUDIT_RULES.length, 8);
  for (const rule of SKILL_AUDIT_RULES) {
    assert.ok(rule.id, '缺少 rule.id');
    assert.ok(['high', 'medium', 'low'].includes(rule.severity), `非法 severity: ${rule.severity}`);
    assert.ok(Array.isArray(rule.keepWhen) && rule.keepWhen.length > 0, `${rule.id} 缺少 keepWhen`);
    assert.ok(Array.isArray(rule.dropWhen) && rule.dropWhen.length > 0, `${rule.id} 缺少 dropWhen`);
  }
});

test('健康技能零违规通过，含有效相对链接与反向排除边界', () => {
  const dir = makeTempDir();
  writeSkill(dir, 'demo-craft', [
    '---',
    'name: demo-craft',
    'description: 用于自动化构建检查与回归分析。不用于日常文档排版或业务需求编写。',
    '---',
    '',
    '# Demo Craft',
    '',
    '参考 [指南](references/guide.md)。',
    ''
  ].join('\n'), { files: { 'references/guide.md': '# Guide\n' } });

  const res = auditSkillPaths([dir], { workspaceRoot: dir });
  assert.equal(res.scannedSkills.length, 1);
  assert.equal(res.summary.total, 0, JSON.stringify(res.findings));
  assert.match(formatSkillAuditFindings(res), /技能静态体检通过/);
});

test('检出 BOM、名称不符、description 超预算、缺排除边界与断链/敏感信息', () => {
  const dir = makeTempDir();
  const fakeSecret = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4';
  const fakeWinPath = 'C:' + '\\Users\\' + 'sample_dev_account\\secret.txt';
  const longDesc = '用于测试各种复杂场景的技能描述，'.repeat(70); // > 1024 字符且无反向排除

  writeSkill(dir, 'bad-skill', [
    '---',
    'name: mismatch-name',
    `description: ${longDesc}`,
    '---',
    '',
    '# Bad Skill',
    '',
    '无效链接：[缺失文件](references/missing.md)',
    `泄露路径：${fakeWinPath}`,
    `泄露凭据：${fakeSecret}`,
    ''
  ].join('\n'), { bom: true });

  const res = auditSkillPaths([dir], { workspaceRoot: dir });
  const ruleIds = new Set(res.findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('skill-frontmatter-schema'));
  assert.ok(ruleIds.has('skill-description-budget'));
  assert.ok(ruleIds.has('skill-missing-boundary'));
  assert.ok(ruleIds.has('skill-broken-local-link'));

  // 凭据文本不得在 finding 中明文透出
  const formatted = formatSkillAuditFindings(res);
  assert.ok(!formatted.includes(fakeSecret), '输出不得明文泄露凭据');
  assert.match(formatted, /保留条件 \(keepWhen\)/);
  assert.match(formatted, /误报排除 \(dropWhen\)/);
});

test('跳过代码块内示例链接，但仍捕获巨型单体与强硬指令词泛滥', () => {
  const dir = makeTempDir();
  const filler = Array.from({ length: 60 }, (_, i) => `- 必须严禁绝对禁止忽略第 ${i + 1} 条一般建议。`).join('\n');
  const padding = Array.from({ length: 360 }, (_, i) => `普通行 ${i + 1}`).join('\n');
  writeSkill(dir, 'huge-skill', [
    '---',
    'name: huge-skill',
    'description: 用于大文件检测测试。不用于普通任务。',
    '---',
    '',
    '# Huge',
    '',
    '```markdown',
    '[示例假链接](not/exists.md)',
    '```',
    '',
    filler,
    padding,
    ''
  ].join('\n'));

  const res = auditSkillPaths([dir], { workspaceRoot: dir });
  const ruleIds = new Set(res.findings.map((f) => f.ruleId));
  assert.ok(!ruleIds.has('skill-broken-local-link'), '代码块内示例链接不应误报断链');
  assert.ok(ruleIds.has('skill-oversized-monolith'));
  assert.ok(ruleIds.has('skill-imperative-bloat'));
});

test('跨源查重：精准捕获跨目录同名撞车与触发描述高重叠，放行互相声明分工的互补技能', () => {
  const mainDir = makeTempDir('tg-main-');
  const compareDir = makeTempDir('tg-cmp-');

  writeSkill(mainDir, 'dup-skill', [
    '---',
    'name: dup-skill',
    'description: 用于性能测试分析。不用于界面开发。',
    '---',
    '# Main Dup\n'
  ].join('\n'));

  writeSkill(compareDir, 'dup-skill', [
    '---',
    'name: dup-skill',
    'description: 另一处同名技能。不用于界面开发。',
    '---',
    '# Compare Dup\n'
  ].join('\n'));

  writeSkill(mainDir, 'alpha-audit', [
    '---',
    'name: alpha-audit',
    'description: 针对数据库查询慢日志索引执行计划分析与性能调优排查。不用于前端样式。',
    '---',
    '# Alpha\n'
  ].join('\n'));

  writeSkill(compareDir, 'beta-audit', [
    '---',
    'name: beta-audit',
    'description: 针对数据库查询慢日志索引执行计划分析与性能调优排查指南。不用于前端样式。',
    '---',
    '# Beta\n'
  ].join('\n'));

  // 互相提及分工的互补技能不应误报重叠
  writeSkill(mainDir, 'ppt-ext', [
    '---',
    'name: ppt-ext',
    'description: 对外宣讲汇报幻灯片模板生成与排版规范，内部汇报交由 ppt-int 处理。',
    '---',
    '# Ext\n'
  ].join('\n'));
  writeSkill(compareDir, 'ppt-int', [
    '---',
    'name: ppt-int',
    'description: 内部宣讲汇报幻灯片模板生成与排版规范，对外汇报交由 ppt-ext 处理。',
    '---',
    '# Int\n'
  ].join('\n'));

  const res = auditSkillPaths([
    { path: mainDir, isCompare: false },
    { path: compareDir, isCompare: true }
  ], { workspaceRoot: mainDir });

  const collisions = res.findings.filter((f) => f.ruleId === 'skill-name-or-trigger-collision');
  assert.ok(collisions.some((f) => f.severity === 'high' && f.message.includes('dup-skill')), '应命中同名高危撞车');
  assert.ok(collisions.some((f) => f.severity === 'medium' && f.message.includes('beta-audit')), '应命中高重叠中危提示');
  assert.ok(!collisions.some((f) => f.message.includes('ppt-int')), '互相声明分工的互补技能不应误报重叠');
});

test('新建的 skill-craft 自身零违规通过静态体检', () => {
  const res = auditSkillPaths([join(repoRoot, 'skills', 'skill-craft')], { workspaceRoot: repoRoot });
  assert.equal(res.scannedSkills.length, 1);
  assert.equal(res.summary.total, 0, JSON.stringify(res.findings, null, 2));
});
