import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  HYGIENE_SEVERITIES,
  auditWorkspaceHygiene,
  loadProjectHygieneConfig
} from '../src/core/repo-hygiene-audit.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-hygiene-custom-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('customRules 支持 block/warn 分级、files glob 范围限定与 blockCount 阻断统计', () => {
  const ws = makeTempDir();
  mkdirSync(join(ws, '.claude'), { recursive: true });
  mkdirSync(join(ws, 'src', 'ui'), { recursive: true });
  mkdirSync(join(ws, 'scripts'), { recursive: true });

  writeFileSync(
    join(ws, '.claude', 'hygiene.json'),
    JSON.stringify({
      customRules: [
        {
          pattern: 'dangerouslySetInnerHTML',
          message: '禁止使用 dangerouslySetInnerHTML',
          files: ['src/ui/**'],
          severity: 'block'
        },
        {
          pattern: 'TODO_TEMP_HACK',
          message: '请清理临时 TODO_TEMP_HACK 标记',
          files: ['*.mjs'],
          severity: 'warn'
        },
        {
          pattern: 'FORBIDDEN_GLOBAL_TOKEN',
          message: '全仓禁止出现 FORBIDDEN_GLOBAL_TOKEN',
          severity: 'warn'
        }
      ]
    }, null, 2),
    'utf8'
  );

  writeFileSync(
    join(ws, 'src', 'ui', 'view.ts'),
    'export const x = "dangerouslySetInnerHTML";\nexport const y = "FORBIDDEN_GLOBAL_TOKEN";\n',
    'utf8'
  );
  writeFileSync(
    join(ws, 'scripts', 'helper.mjs'),
    '// dangerouslySetInnerHTML 不在 src/ui/** 下不应命中\n// TODO_TEMP_HACK 应命中 warn\n',
    'utf8'
  );

  const cfg = loadProjectHygieneConfig(ws);
  assert.ok(cfg);
  assert.equal(cfg.customRules.length, 3);
  assert.equal(cfg.customRules[0].severity, HYGIENE_SEVERITIES.BLOCK);
  assert.equal(cfg.customRules[1].severity, HYGIENE_SEVERITIES.WARN);

  const report = auditWorkspaceHygiene(['src/ui/view.ts', 'scripts/helper.mjs'], {
    workspaceRoot: ws,
    hasRemote: false
  });

  const customFindings = report.findings.filter((f) => f.code === 'custom_rule');
  assert.equal(customFindings.length, 3);
  assert.equal(report.blockCount, 1);
  assert.equal(report.warnCount, 2);

  const blockHit = customFindings.find((f) => f.severity === HYGIENE_SEVERITIES.BLOCK);
  assert.ok(blockHit);
  assert.equal(blockHit.file, 'src/ui/view.ts');
  assert.equal(blockHit.line, 1);
  assert.equal(blockHit.message, '禁止使用 dangerouslySetInnerHTML');

  const mjsHit = customFindings.find((f) => f.file === 'scripts/helper.mjs');
  assert.ok(mjsHit);
  assert.equal(mjsHit.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(mjsHit.line, 2);
});

test('customRules 反向用例：非法正则与超长 pattern 安全跳过，其余规则正常工作', () => {
  const ws = makeTempDir();
  mkdirSync(join(ws, '.claude'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  writeFileSync(
    join(ws, '.claude', 'hygiene.json'),
    JSON.stringify({
      customRules: [
        {
          pattern: '[unclosed_group(',
          message: '非法正则必须被安全跳过',
          severity: 'block'
        },
        {
          pattern: 'a'.repeat(300),
          message: '超过 256 字符的 pattern 必须被跳过',
          severity: 'block'
        },
        {
          pattern: 'BANNED_CALL\\(',
          message: '禁止调用 BANNED_CALL',
          files: ['src/**'],
          severity: 'block'
        }
      ]
    }),
    'utf8'
  );

  writeFileSync(join(ws, 'src', 'app.js'), 'BANNED_CALL(123);\n', 'utf8');

  const cfg = loadProjectHygieneConfig(ws);
  assert.ok(cfg);
  assert.equal(cfg.customRules.length, 1);
  assert.equal(cfg.customRules[0].pattern, 'BANNED_CALL\\(');

  const report = auditWorkspaceHygiene(['src/app.js'], { workspaceRoot: ws, hasRemote: false });
  assert.equal(report.blockCount, 1);
  assert.equal(report.findings[0].code, 'custom_rule');
});

test('customRules 反向用例：越界文件路径被拒绝且全部越界时不退化为全仓匹配', () => {
  const ws = makeTempDir();
  mkdirSync(join(ws, '.claude'), { recursive: true });
  mkdirSync(join(ws, 'src'), { recursive: true });

  writeFileSync(
    join(ws, '.claude', 'hygiene.json'),
    JSON.stringify({
      customRules: [
        {
          pattern: 'SHOULD_NOT_TRIGGER',
          message: '全部越界路径应拒绝整条规则',
          files: ['../escape.js', '/etc/passwd', 'C:/Windows/win.ini', 'src/../../secret.txt'],
          severity: 'block'
        },
        {
          pattern: 'MIXED_RULE_HIT',
          message: '混合路径仅保留合法相对路径',
          files: ['../escape.js', 'src/allowed.js'],
          severity: 'warn'
        }
      ]
    }),
    'utf8'
  );

  writeFileSync(join(ws, 'src', 'allowed.js'), 'const a = "SHOULD_NOT_TRIGGER";\nconst b = "MIXED_RULE_HIT";\n', 'utf8');
  writeFileSync(join(ws, 'src', 'other.js'), 'const a = "SHOULD_NOT_TRIGGER";\nconst b = "MIXED_RULE_HIT";\n', 'utf8');

  const cfg = loadProjectHygieneConfig(ws);
  assert.ok(cfg);
  assert.equal(cfg.customRules.length, 1);
  assert.deepEqual(cfg.customRules[0].files, ['src/allowed.js']);

  const report = auditWorkspaceHygiene(['src/allowed.js', 'src/other.js'], { workspaceRoot: ws, hasRemote: false });
  assert.equal(report.blockCount, 0);
  assert.equal(report.warnCount, 1);
  assert.equal(report.findings[0].file, 'src/allowed.js');
  assert.equal(report.findings[0].code, 'custom_rule');
});

test('customRules 支持直接通过 projectConfig 传入纯 JSON 对象并同样执行越界与非法正则校验', () => {
  const ws = makeTempDir();
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'index.mjs'), 'const x = "DIRECT_HIT";\n', 'utf8');

  const report = auditWorkspaceHygiene(['src/index.mjs'], {
    workspaceRoot: ws,
    hasRemote: false,
    projectConfig: {
      customRules: [
        { pattern: '(invalid', message: '坏正则', severity: 'block' },
        { pattern: 'DIRECT_HIT', message: '直接传入命中', files: ['src/*.mjs'], severity: 'block' }
      ]
    }
  });

  assert.equal(report.blockCount, 1);
  assert.equal(report.findings[0].code, 'custom_rule');
  assert.equal(report.findings[0].message, '直接传入命中');
});
