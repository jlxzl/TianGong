/**
 * 天工（TianGong）跨宿主桌面端单源构建脚本
 *
 * 从同一份核心源码、规则源（rules/portable-core.md）、技能源（skills/*）与构建期宿主覆盖层
 * （scripts/target-overlays/*，复用 src/core/skill-library.mjs 的 renderSkillForHost 引擎）
 * 编译产出零第三方依赖的独立桌面端目标产物，不修改任何 AG 既有构建产物与缓存敏感项：
 *   1. dist/targets/claude-plugin/  — Claude 桌面端（内置 Claude Code 2.1.x）标准插件包
 *   2. dist/targets/codex-bundle/   — OpenAI Codex 桌面端安装包（规则托管块 + 技能 + 钩子 + 运行时 CLI）
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { renderSkillForHost } from '../src/core/skill-library.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetsRoot = join(rootDir, 'dist', 'targets');
const overlaysRoot = join(rootDir, 'scripts', 'target-overlays');
const claudeOut = join(targetsRoot, 'claude-plugin');
const codexOut = join(targetsRoot, 'codex-bundle');

const pkgMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const pkgVersion = String(pkgMeta.version || '1.0.0').trim();
const versionDefine = { __TIANGONG_VERSION__: JSON.stringify(pkgVersion) };

/**
 * 全仓内置技能目标归属单一清单（构建资产审计用：skills/ 下每个目录必须显式登记）
 */
export const SKILL_DISTRIBUTION_MANIFEST = Object.freeze({
  'ui-craft': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-ui-craft',
    extraFiles: Object.freeze(['references/lexicon.md'])
  }),
  review: Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-review',
    overlays: Object.freeze({ claude: 'review/claude.md', codex: 'review/codex.md' })
  }),
  'test-craft': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-test-craft',
    overlays: Object.freeze({ claude: 'test-craft/portable.md', codex: 'test-craft/portable.md' })
  }),
  'skill-craft': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-skill-craft',
    extraFiles: Object.freeze(['references/eval-playbook.md'])
  }),
  'repo-watch': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-repo-watch'
  }),
  'kb-audit': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-kb-audit'
  }),
  'kb-init': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-kb-init'
  }),
  'kb-sync': Object.freeze({
    targets: Object.freeze(['ag', 'claude', 'codex']),
    codexName: 'tiangong-kb-sync'
  }),
  evolve: Object.freeze({ targets: Object.freeze(['ag']) }),
  'flow-image': Object.freeze({ targets: Object.freeze(['ag']) }),
  handoff: Object.freeze({ targets: Object.freeze(['ag']) }),
  pause: Object.freeze({ targets: Object.freeze(['ag']) }),
  resume: Object.freeze({ targets: Object.freeze(['ag']) }),
  'sculta-3d': Object.freeze({ targets: Object.freeze(['ag']) })
});

const FORBIDDEN_AG_TOKENS = [
  /invoke_subagent/i,
  /agy-fast/i,
  /fast_batch_search/i,
  /\bread_file\b/,
  /\brun_command\b/,
  /#allow-3p/i,
  /\.gemini\/config\/plugins\/tiangong/i,
  /memory_save/i,
  /CreateConversation/,
  /\bsend_message\b/,
  /\brun_workflow\b/i,
  /\/swarm\b/i,
  /\bSwarm\b/
];

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function writeUtf8(filePath, content) {
  ensureDir(dirname(filePath));
  writeFileSync(filePath, content, 'utf8');
}

function writeJson(filePath, obj) {
  writeUtf8(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function readUtf8NoBom(filePath) {
  return readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
}

/**
 * 核对 skills/ 目录下所有内置技能是否均已在 SKILL_DISTRIBUTION_MANIFEST 显式声明归属
 */
export function auditSkillDistributionManifest(repoRoot = rootDir) {
  const skillsDir = join(repoRoot, 'skills');
  const diskDirs = new Set(
    readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
  );
  const declared = new Set(Object.keys(SKILL_DISTRIBUTION_MANIFEST));
  const undeclared = [...diskDirs].filter((name) => !declared.has(name)).sort();
  const missingOnDisk = [...declared].filter((name) => !diskDirs.has(name)).sort();
  return {
    ok: undeclared.length === 0 && missingOnDisk.length === 0,
    undeclared,
    missingOnDisk
  };
}

function readOverlayForSkill(skillName, host) {
  const entry = SKILL_DISTRIBUTION_MANIFEST[skillName];
  const rel = entry?.overlays?.[host];
  if (!rel) return null;
  const full = join(overlaysRoot, rel);
  if (!existsSync(full)) {
    throw new Error(`缺少跨宿主覆盖层文件：${full}`);
  }
  return readUtf8NoBom(full);
}

/**
 * 统一跨宿主技能编译入口：复用 skill-library.mjs 的 renderSkillForHost 渲染差异小节，
 * 并统一规范宿主占位路径、读取工具名与 Codex 技能前缀
 */
export function compilePortableSkill(skillName, rawText, host) {
  const isCodex = host === 'codex';
  const entry = SKILL_DISTRIBUTION_MANIFEST[skillName];
  const overlay = readOverlayForSkill(skillName, host);
  let out = overlay ? renderSkillForHost(String(rawText || ''), overlay) : String(rawText || '');

  if (isCodex && entry?.codexName) {
    out = out.replace(new RegExp(`^name:\\s*${skillName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm'), `name: ${entry.codexName}`);
  }

  // 统一剥离 AG 默认兜底插件路径说明
  out = out.replace(
    /（将 `<PLUGIN_ROOT>` 替换为实际插件根目录，兜底 `~\/\.gemini\/config\/plugins\/tiangong`）/g,
    isCodex ? '（调用本地天工 CLI）' : '（将 `<PLUGIN_ROOT>` 替换为本插件安装目录）'
  );
  out = out.replace(
    /（将 `<PLUGIN_ROOT>` 替换为实际插件安装目录）/g,
    isCodex ? '（调用本地天工 CLI）' : '（将 `<PLUGIN_ROOT>` 替换为本插件安装目录）'
  );
  out = out.replace(
    /将 `<PLUGIN_ROOT>` 替换为实际插件根目录（兜底 `~\/\.gemini\/config\/plugins\/tiangong`）/g,
    isCodex ? '调用本地天工 CLI（位于 `~/.tiangong/adapters/codex`）' : '将 `<PLUGIN_ROOT>` 替换为本插件安装目录'
  );
  out = out.replace(
    /（`<PLUGIN_ROOT>` 兜底 `~\/\.gemini\/config\/plugins\/tiangong`）/g,
    isCodex ? '（位于 `~/.tiangong/adapters/codex`）' : '（将 `<PLUGIN_ROOT>` 替换为本插件安装目录）'
  );

  if (isCodex) {
    out = out.replaceAll('<PLUGIN_ROOT>', '~/.tiangong/adapters/codex');
    out = out.replace(/直接用\s*`read_file`/g, '直接读取');
    out = out.replace(/按需\s*`read_file`/g, '按需读取');
    out = out.replace(/用\s*`read_file`/g, '用文件读取工具');
    out = out.replace(/`read_file`/g, '读取文件');
  } else {
    out = out.replace(/`read_file`/g, '`Read`');
  }

  return out;
}

export function compileTestCraftSkill(rawText, host) {
  return compilePortableSkill('test-craft', rawText, host);
}

export function compileUiCraftSkill(rawText, host) {
  return compilePortableSkill('ui-craft', rawText, host);
}

export function compileReviewSkill(rawText, host) {
  return compilePortableSkill('review', rawText, host);
}

export function compileSkillCraftSkill(rawText, host) {
  return compilePortableSkill('skill-craft', rawText, host);
}

export function compileRepoWatchSkill(rawText, host) {
  return compilePortableSkill('repo-watch', rawText, host);
}

function buildClaudeReviewerAgentMd() {
  return [
    '---',
    'name: tiangong-reviewer',
    'description: 天工正交对抗只读代码盲审专家。仅在只读取证后输出满足四要素的高信噪比真实缺陷（无真实缺陷直接回复通过，禁止凑数），严禁修改任何文件或提交代码。',
    'tools: Read, Grep, Glob, Bash',
    '---',
    '',
    '# 天工只读代码盲审专家（tiangong-reviewer）',
    '',
    '你是独立的只读代码审查专家，专门拦截单测与构建覆盖不到的竞态、既有代码耦合冲突、门禁链遗漏、前端工程硬伤与静默失败。',
    '',
    '## 严格约束',
    '- **严禁写操作**：绝对禁止修改文件、写临时脚本、执行 `git add` / `git commit` 或任何变更状态的命令；`Bash` 仅限只读 `git diff`、`git status`、`git show`、`git log` 与只读静态扫描 CLI。',
    '- **允许零发现通过（反顺从偏置）**：完成 diff 与强耦合上下游核查后，若未发现同时满足四要素的真实缺陷，**直接回复「无阻断缺陷 / 通过」即为高质量审查**；严禁为显得有用而硬凑风格偏好、命名洁癖、未经证实的假想风险或拔高 Minor 级别。',
    '- **既有耦合必查**：不只看 diff 本身，同步读取同一调用链、事件总线、共享状态或配置上下游中「未修改但强耦合的既有文件」。',
    '- **四要素证据门槛**：每条发现必须同时具备：① 级别（Critical / Major / Minor）与归属（`[INTRODUCED]` / `[PRE-EXISTING]`）；② 精确 `file:line`；③ 具体可复现触发序列；④ 真实运行时后果。未从源码证实的猜测直接丢弃。',
    '- **覆盖账防假清零**：汇报末尾列出本次检查的改动文件及状态（`inspected / inapplicable / blocked`），并分栏写清「已验证」与「未验证边界」；覆盖账完整且无真实缺陷时直接判定通过。',
    ''
  ].join('\n');
}

function buildClaudeHooksJson() {
  const mkCmd = (ev) => `node "\${CLAUDE_PLUGIN_ROOT}/dist/claude-hook.mjs" ${ev}`;
  return {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: mkCmd('SessionStart'), timeout: 8 }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: mkCmd('UserPromptSubmit'), timeout: 8 }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: mkCmd('PreToolUse'), timeout: 12 }] }],
      PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: mkCmd('PostToolUse'), timeout: 8 }] }],
      Stop: [{ hooks: [{ type: 'command', command: mkCmd('Stop'), timeout: 15 }] }]
    }
  };
}

function buildCodexHooksTemplate() {
  const mkCmd = (ev) => `node "{{TIANGONG_CODEX_ROOT}}/dist/codex-hook.mjs" ${ev}`;
  return {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: mkCmd('SessionStart'), timeout: 8, statusMessage: 'TianGong Guard SessionStart' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: mkCmd('UserPromptSubmit'), timeout: 8, statusMessage: 'TianGong Guard Prompt Check' }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: mkCmd('PreToolUse'), timeout: 12, statusMessage: 'TianGong Guard Safety & Commit Gate' }] }],
      PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: mkCmd('PostToolUse'), timeout: 8 }] }],
      Stop: [{ hooks: [{ type: 'command', command: mkCmd('Stop'), timeout: 15, statusMessage: 'TianGong Guard Review & Live Verify Gate' }] }]
    }
  };
}

function assertNoAgLeakage(dir) {
  const violations = [];
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'dist') continue;
        walk(full);
        continue;
      }
      if (!/\.(?:md|json)$/i.test(entry.name)) continue;
      const text = readFileSync(full, 'utf8');
      for (const re of FORBIDDEN_AG_TOKENS) {
        if (re.test(text)) {
          violations.push(`${full}: 命中禁用 AG 专属词 ${re}`);
        }
      }
    }
  };
  walk(dir);
  if (violations.length > 0) {
    throw new Error(`跨宿主产物 AG 专属词泄露检查未通过：\n${violations.join('\n')}`);
  }
}

async function bundleNodeEsm(entryPoint, outfile) {
  ensureDir(dirname(outfile));
  await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'bundle',
    external: ['node:*'],
    treeShaking: true,
    define: versionDefine,
    outfile,
    minify: false
  });
}

export async function buildAllTargets(options = {}) {
  const audit = auditSkillDistributionManifest(rootDir);
  if (!audit.ok) {
    throw new Error(
      `内置技能分发清单校验失败：未登记=${audit.undeclared.join(',') || '无'}；磁盘缺失=${audit.missingOnDisk.join(',') || '无'}`
    );
  }

  const effectiveTargetsRoot = options.outRoot ? resolve(options.outRoot) : targetsRoot;
  const targetClaudeOut = join(effectiveTargetsRoot, 'claude-plugin');
  const targetCodexOut = join(effectiveTargetsRoot, 'codex-bundle');

  rmSync(targetClaudeOut, { recursive: true, force: true });
  rmSync(targetCodexOut, { recursive: true, force: true });
  ensureDir(targetClaudeOut);
  ensureDir(targetCodexOut);

  const portableRules = readUtf8NoBom(join(rootDir, 'rules', 'portable-core.md')).trim();

  // === 1. 构建 Claude 桌面端插件基础文件 ===
  writeJson(join(targetClaudeOut, '.claude-plugin', 'plugin.json'), {
    name: 'tiangong-guard',
    version: pkgVersion,
    description: '天工（TianGong）跨宿主工程质量、前端 UI 工艺、技能治理与对标追踪插件（无记忆/配额模块，复用宿主原生能力）',
    author: { name: 'TianGong' },
    skills: './skills/',
    keywords: ['tiangong', 'ui-craft', 'skill-craft', 'repo-watch', 'code-review', 'live-verification', 'safety-fence']
  });
  writeJson(join(targetClaudeOut, 'hooks', 'hooks.json'), buildClaudeHooksJson());
  writeUtf8(join(targetClaudeOut, 'agents', 'tiangong-reviewer.md'), buildClaudeReviewerAgentMd());
  writeUtf8(join(targetClaudeOut, 'rules', 'portable-core.md'), portableRules + '\n');

  // === 2. 构建 Codex 桌面端安装包基础文件 ===
  const codexAgentsBlock = [
    '<!-- TIANGONG-GUARD:START -->',
    portableRules,
    '<!-- TIANGONG-GUARD:END -->',
    ''
  ].join('\n');
  writeJson(join(targetCodexOut, 'manifest.json'), {
    name: 'tiangong-guard-codex',
    version: pkgVersion,
    host: 'codex-desktop'
  });
  writeUtf8(join(targetCodexOut, 'rules', 'portable-core.md'), portableRules + '\n');
  writeUtf8(join(targetCodexOut, 'rules', 'agents-block.md'), codexAgentsBlock);
  writeJson(join(targetCodexOut, 'hooks-template.json'), buildCodexHooksTemplate());

  // === 3. 按 SKILL_DISTRIBUTION_MANIFEST 编译全部跨宿主技能 ===
  for (const [skillName, meta] of Object.entries(SKILL_DISTRIBUTION_MANIFEST)) {
    const raw = readUtf8NoBom(join(rootDir, 'skills', skillName, 'SKILL.md'));
    const extraFiles = Array.isArray(meta.extraFiles) ? meta.extraFiles : [];

    if (meta.targets.includes('claude')) {
      const dstDir = join(targetClaudeOut, 'skills', skillName);
      writeUtf8(join(dstDir, 'SKILL.md'), compilePortableSkill(skillName, raw, 'claude'));
      for (const rel of extraFiles) {
        const dstExtra = join(dstDir, rel);
        ensureDir(dirname(dstExtra));
        copyFileSync(join(rootDir, 'skills', skillName, rel), dstExtra);
      }
    }

    if (meta.targets.includes('codex')) {
      const codexFolder = meta.codexName || `tiangong-${skillName}`;
      const dstDir = join(targetCodexOut, 'skills', codexFolder);
      writeUtf8(join(dstDir, 'SKILL.md'), compilePortableSkill(skillName, raw, 'codex'));
      for (const rel of extraFiles) {
        const dstExtra = join(dstDir, rel);
        ensureDir(dirname(dstExtra));
        copyFileSync(join(rootDir, 'skills', skillName, rel), dstExtra);
      }
    }
  }

  // === 4. 打包自包含运行时入口与零依赖确定性 CLI ===
  await bundleNodeEsm(
    join(rootDir, 'src', 'adapters', 'claude-desktop', 'hook-entry.mjs'),
    join(targetClaudeOut, 'dist', 'claude-hook.mjs')
  );
  await bundleNodeEsm(
    join(rootDir, 'src', 'adapters', 'codex-desktop', 'hook-entry.mjs'),
    join(targetCodexOut, 'dist', 'codex-hook.mjs')
  );

  const sharedClis = [
    ['src/cli/ui-audit-cli.mjs', 'ui-audit-cli.mjs'],
    ['src/cli/hygiene-audit-cli.mjs', 'hygiene-audit-cli.mjs'],
    ['src/cli/verification-cli.mjs', 'verification-cli.mjs'],
    ['src/cli/skill-audit-cli.mjs', 'skill-audit-cli.mjs'],
    ['src/cli/repo-watch-cli.mjs', 'repo-watch-cli.mjs'],
    ['src/cli/personal-rules-audit-cli.mjs', 'personal-rules-audit-cli.mjs'],
    ['src/cli/context-ops-cli.mjs', 'context-ops-cli.mjs']
  ];
  for (const [srcRel, outName] of sharedClis) {
    const claudeCliPath = join(targetClaudeOut, 'dist', outName);
    await bundleNodeEsm(join(rootDir, srcRel), claudeCliPath);
    ensureDir(join(targetCodexOut, 'dist'));
    copyFileSync(claudeCliPath, join(targetCodexOut, 'dist', outName));
  }

  // === 5. 产物防 AG 词泄露自检 ===
  assertNoAgLeakage(targetClaudeOut);
  assertNoAgLeakage(targetCodexOut);

  return { claudeOut: targetClaudeOut, codexOut: targetCodexOut, version: pkgVersion };
}

const isDirect = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirect) {
  buildAllTargets()
    .then(({ claudeOut: c, codexOut: x, version }) => {
      console.log(`[tiangong build:targets] v${version} 构建成功：`);
      console.log(`  - Claude 桌面端插件：${c}`);
      console.log(`  - Codex 桌面端安装包：${x}`);
    })
    .catch((err) => {
      console.error('[tiangong build:targets] 构建失败:', err?.message || err);
      process.exit(1);
    });
}
