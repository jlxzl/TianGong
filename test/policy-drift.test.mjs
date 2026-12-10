import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPLOY_FILES, REQUIRED_CORE_FILES } from '../src/core/release-package.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_AGENTS_RULES_BYTES = 12288;

const CORE_ESCAPE_HATCHES = Object.freeze([
  '#allow-3p',
  '#force',
  '#continue',
  '#skip-plan',
  '#skip-review',
  '#skip-verify',
  '#skip-ui-craft',
  '#skip-3d',
  '#skip-plan-drift',
  '#skip-relay',
  '#skip-hygiene'
]);

const JSON_CONFIG_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'sidecars/native-bridge/sidecar.json'
]);

const SKIP_TEXT_HYGIENE_EXTS = new Set(['.svg', '.png', '.webp', '.jpg', '.jpeg', '.ico', '.gif']);

const PLACEHOLDER_USERNAMES = new Set([
  '<user>',
  '<username>',
  '<name>',
  'user',
  'username',
  'alice',
  'bob',
  'example',
  'yourname',
  'runner',
  'vscode',
  'admin',
  'test',
  'xxx',
  'dev',
  'foo',
  'bar'
]);

function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function escapeRegExp(raw) {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasEscapeHatchTag(text, tag) {
  return new RegExp(`${escapeRegExp(tag)}(?![A-Za-z0-9-])`).test(text);
}

function parseInstallPs1Files(ps1Text) {
  const blockMatch = ps1Text.match(/\$files\s*=\s*@\(([\s\S]*?)\r?\n\)/);
  assert.ok(blockMatch, 'scripts/install.ps1 缺少 $files = @(...) 映射表');
  const entries = [];
  const pairRegex = /@\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)/g;
  let match;
  while ((match = pairRegex.exec(blockMatch[1])) !== null) {
    entries.push({
      src: match[1].replace(/\\/g, '/'),
      dst: match[2].replace(/\\/g, '/')
    });
  }
  return entries;
}

function parseBuildOutputMjs(buildText) {
  const outputs = new Set();
  const patterns = [
    /outfile\s*:\s*join\(\s*distDir\s*,\s*['"]([^'"]+\.mjs)['"]\s*\)/g,
    /outfile\s*:\s*join\(\s*rootDir\s*,\s*['"]dist['"]\s*,\s*['"]([^'"]+\.mjs)['"]\s*\)/g,
    /outfile\s*:\s*join\(\s*rootDir\s*,\s*['"]dist\/([^'"]+\.mjs)['"]\s*\)/g
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(buildText)) !== null) {
      outputs.add(`dist/${match[1]}`);
    }
  }
  return outputs;
}

function findPersonalAbsPaths(text) {
  const hits = [];
  const userHomePattern = new RegExp(
    '(?<![A-Za-z0-9_])(?:[A-Za-z]:[/\\\\]Users[/\\\\]|\\/(?:Users|home)\\/)([^/\\\\\\s"\'`<>\\)\\]]+)',
    'gi'
  );
  let match;
  while ((match = userHomePattern.exec(text)) !== null) {
    const userSegment = String(match[1] || '').toLowerCase();
    if (!PLACEHOLDER_USERNAMES.has(userSegment) && !/^[<{[%$]/.test(userSegment)) {
      hits.push(match[0]);
    }
  }

  const drivePattern = new RegExp(
    '(?<![A-Za-z0-9_:])([A-Za-z]:(?:\\\\|\\/(?!\\/))[^\\s"\'`<>\\)\\]]+)',
    'g'
  );
  while ((match = drivePattern.exec(text)) !== null) {
    const full = match[1];
    const userWinMatch = full.match(/^[A-Za-z]:[/\\]Users[/\\]([^/\\]+)/i);
    if (userWinMatch && PLACEHOLDER_USERNAMES.has(userWinMatch[1].toLowerCase())) {
      continue;
    }
    if (!hits.includes(full)) {
      hits.push(full);
    }
  }
  return hits;
}

function findRealConversationUris(text) {
  const uriRegex = new RegExp('conversation:' + '\\/\\/[0-9a-f-]{8,}', 'gi');
  return text.match(uriRegex) || [];
}

function findBidiControlChars(text) {
  const bidiRegex = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
  return text.match(bidiRegex) || [];
}

function findEmojiChars(text) {
  const emojiRegex = /\p{Extended_Pictographic}/gu;
  return text.match(emojiRegex) || [];
}

function parseSkillFrontmatter(content) {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return null;
  const lines = fmMatch[1].split(/\r?\n/);
  const parsed = { name: '', description: '' };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (key !== 'name' && key !== 'description') continue;
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const parts = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+\S/.test(lines[j]) || lines[j].trim() === '') {
          if (lines[j].trim()) parts.push(lines[j].trim());
          i = j;
        } else {
          break;
        }
      }
      parsed[key] = parts.join(' ').trim();
    } else {
      parsed[key] = val.replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return parsed;
}

function extractRelativeMarkdownLinks(markdownText) {
  const stripped = markdownText
    .replace(/^[ \t]*`{3,}[^\r\n]*\r?\n[\s\S]*?^[ \t]*`{3,}[ \t]*$/gm, '')
    .replace(/^[ \t]*~{3,}[^\r\n]*\r?\n[\s\S]*?^[ \t]*~{3,}[ \t]*$/gm, '')
    .replace(/`[^`\r\n]+`/g, '');
  const targets = [];
  const linkRegex = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let match;
  while ((match = linkRegex.exec(stripped)) !== null) {
    let raw = match[1].trim();
    if (!raw || /[<>{}]/.test(raw)) continue;
    raw = raw.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim();
    if (!raw) continue;
    if (/^(?:https?:|mailto:|file:|data:|#)/i.test(raw)) continue;
    if (raw.startsWith('/')) continue;
    const cleanTarget = raw.split('#')[0].split('?')[0].trim();
    if (!cleanTarget) continue;
    let decoded = cleanTarget;
    try {
      decoded = decodeURIComponent(cleanTarget);
    } catch {}
    targets.push(decoded);
  }
  return targets;
}

test('常驻规则体积红线：rules/AGENTS.md 无 BOM 且 UTF-8 字节数 <= 12288', () => {
  const raw = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'));
  assert.equal(hasUtf8Bom(raw), false, 'rules/AGENTS.md 不得包含 UTF-8 BOM');
  assert.ok(
    raw.byteLength <= MAX_AGENTS_RULES_BYTES,
    `rules/AGENTS.md UTF-8 字节数（${raw.byteLength}）超过 ${MAX_AGENTS_RULES_BYTES} 上限`
  );
});

test('核心逃生口一致性：全部核心逃生口在 README.md 与 src/modules/quota-guard/*.mjs 中均无遗漏', () => {
  const readmeText = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  const guardDir = join(REPO_ROOT, 'src', 'modules', 'quota-guard');
  const guardFiles = readdirSync(guardDir).filter((name) => name.endsWith('.mjs'));
  assert.ok(guardFiles.length > 0, 'src/modules/quota-guard 目录不能为空');

  const guardSources = guardFiles.map((name) => ({
    name,
    text: readFileSync(join(guardDir, name), 'utf8')
  }));

  for (const tag of CORE_ESCAPE_HATCHES) {
    assert.equal(
      hasEscapeHatchTag(readmeText, tag),
      true,
      `README.md 缺少核心逃生口说明：${tag}`
    );
    const hitFile = guardSources.find((f) => hasEscapeHatchTag(f.text, tag));
    assert.ok(
      hitFile,
      `src/modules/quota-guard/*.mjs 源码中未命中逃生口实现：${tag}`
    );
  }
});

test('分发三端同步：DEPLOY_FILES 与 scripts/install.ps1 $files 双向一致且 dist/*.mjs 均有构建输出', () => {
  const ps1Text = readFileSync(join(REPO_ROOT, 'scripts', 'install.ps1'), 'utf8');
  const buildText = readFileSync(join(REPO_ROOT, 'scripts', 'build.mjs'), 'utf8');

  const installPairs = parseInstallPs1Files(ps1Text);
  assert.ok(installPairs.length > 0, 'scripts/install.ps1 $files 列表不能为空');

  for (const pair of installPairs) {
    assert.equal(
      pair.src,
      pair.dst,
      `scripts/install.ps1 中源路径与目标路径不一致：${pair.src} -> ${pair.dst}`
    );
  }

  const installSet = new Set(installPairs.map((p) => p.dst));
  assert.equal(
    installSet.size,
    installPairs.length,
    'scripts/install.ps1 $files 存在重复条目'
  );

  const deploySet = new Set(DEPLOY_FILES);
  assert.equal(
    deploySet.size,
    DEPLOY_FILES.length,
    'src/core/release-package.mjs DEPLOY_FILES 存在重复条目'
  );

  const missingInInstall = DEPLOY_FILES.filter((f) => !installSet.has(f));
  const extraInInstall = [...installSet].filter((f) => !deploySet.has(f));
  assert.deepEqual(
    missingInInstall,
    [],
    `scripts/install.ps1 缺少 DEPLOY_FILES 中的条目：${missingInInstall.join(', ')}`
  );
  assert.deepEqual(
    extraInInstall,
    [],
    `scripts/install.ps1 包含超出 DEPLOY_FILES 的条目：${extraInInstall.join(', ')}`
  );

  for (const reqFile of REQUIRED_CORE_FILES) {
    assert.ok(
      deploySet.has(reqFile),
      `DEPLOY_FILES 缺少 REQUIRED_CORE_FILES 必需文件：${reqFile}`
    );
  }

  const builtOutputs = parseBuildOutputMjs(buildText);
  const deployDistMjs = DEPLOY_FILES.filter((f) => f.startsWith('dist/') && f.endsWith('.mjs'));
  assert.ok(deployDistMjs.length > 0, 'DEPLOY_FILES 应包含 dist/*.mjs 产物');

  const missingInBuild = deployDistMjs.filter((f) => !builtOutputs.has(f));
  assert.deepEqual(
    missingInBuild,
    [],
    `scripts/build.mjs 缺少 DEPLOY_FILES 中声明的构建输出：${missingInBuild.join(', ')}`
  );

  for (const relPath of DEPLOY_FILES) {
    if (relPath.startsWith('dist/')) continue;
    assert.equal(
      existsSync(join(REPO_ROOT, ...relPath.split('/'))),
      true,
      `DEPLOY_FILES 声明的非构建源文件不存在：${relPath}`
    );
  }
});

test('编码规范回归：install.ps1 必须带 UTF-8 BOM，核心 JSON 配置必须无 BOM 且合法', () => {
  const ps1Bytes = readFileSync(join(REPO_ROOT, 'scripts', 'install.ps1'));
  assert.equal(
    hasUtf8Bom(ps1Bytes),
    true,
    'scripts/install.ps1 必须保留 UTF-8 BOM（兼容 Windows PowerShell 5.1 中文解析）'
  );

  for (const relPath of JSON_CONFIG_FILES) {
    const absPath = join(REPO_ROOT, ...relPath.split('/'));
    const bytes = readFileSync(absPath);
    assert.equal(hasUtf8Bom(bytes), false, `${relPath} 不得包含 UTF-8 BOM`);
    assert.doesNotThrow(
      () => JSON.parse(bytes.toString('utf8')),
      `${relPath} 必须为合法 JSON`
    );
  }
});

test('隐私与文本卫生回归：DEPLOY_FILES 文本文件不含个人绝对路径、真实 conversation URI、Bidi 字符或 emoji', () => {
  const textFiles = DEPLOY_FILES.filter((relPath) => {
    if (relPath.startsWith('dist/')) return false;
    return !SKIP_TEXT_HYGIENE_EXTS.has(extname(relPath).toLowerCase());
  });

  for (const relPath of textFiles) {
    const text = readFileSync(join(REPO_ROOT, ...relPath.split('/')), 'utf8');
    assert.deepEqual(
      findPersonalAbsPaths(text),
      [],
      `${relPath} 不得包含本机个人绝对路径`
    );
    assert.deepEqual(
      findRealConversationUris(text),
      [],
      `${relPath} 不得包含真实会话 UUID 链接`
    );
    assert.deepEqual(
      findBidiControlChars(text),
      [],
      `${relPath} 不得包含 Unicode Bidi 隐藏控制字符`
    );
    assert.deepEqual(
      findEmojiChars(text),
      [],
      `${relPath} 不得包含 emoji 字符`
    );
  }
});

test('技能契约回归：全部 skills/*/SKILL.md 均具有合法 name 与 description frontmatter', () => {
  const skillsDir = join(REPO_ROOT, 'skills');
  const entries = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(entries.length > 0, 'skills 目录不能为空');

  for (const entry of entries) {
    const relPath = `skills/${entry.name}/SKILL.md`;
    const absPath = join(skillsDir, entry.name, 'SKILL.md');
    assert.equal(existsSync(absPath), true, `技能目录缺少 SKILL.md：${relPath}`);
    const content = readFileSync(absPath, 'utf8');
    const fm = parseSkillFrontmatter(content);
    assert.ok(fm, `${relPath} 缺失合法的 YAML frontmatter（--- 到 ---）`);
    assert.ok(fm.name.length > 0, `${relPath} frontmatter 缺少非空 name`);
    assert.equal(fm.name, entry.name, `${relPath} frontmatter name（${fm.name}）与目录名不一致`);
    assert.ok(fm.description.length > 0, `${relPath} frontmatter 缺少非空 description`);
  }
});

test('站内文档链接回归：README.md 与 skills/*/SKILL.md 中的相对 Markdown 链接目标文件均存在', () => {
  const mdFiles = ['README.md'];
  const skillsDir = join(REPO_ROOT, 'skills');
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      mdFiles.push(`skills/${entry.name}/SKILL.md`);
    }
  }

  for (const relPath of mdFiles) {
    const absPath = join(REPO_ROOT, ...relPath.split('/'));
    const text = readFileSync(absPath, 'utf8');
    const links = extractRelativeMarkdownLinks(text);
    for (const target of links) {
      const resolved = resolve(dirname(absPath), target);
      assert.equal(
        existsSync(resolved),
        true,
        `${relPath} 存在死链：(${target}) -> 目标文件不存在`
      );
    }
  }
});
