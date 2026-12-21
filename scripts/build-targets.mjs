/**
 * 天工（TianGong）跨宿主桌面端单源构建脚本
 *
 * 从同一份核心源码、规则源（rules/portable-core.md）与技能源（skills/ui-craft、skills/review、skills/test-craft）
 * 编译产出零第三方依赖的独立桌面端目标产物，不修改任何 AG 既有构建产物与缓存敏感项：
 *   1. dist/targets/claude-plugin/  — Claude 桌面端（内置 Claude Code 2.1.x）标准插件包
 *   2. dist/targets/codex-bundle/   — OpenAI Codex 桌面端安装包（规则托管块 + 技能 + 钩子 + 运行时 CLI）
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetsRoot = join(rootDir, 'dist', 'targets');
const claudeOut = join(targetsRoot, 'claude-plugin');
const codexOut = join(targetsRoot, 'codex-bundle');

const pkgMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const pkgVersion = String(pkgMeta.version || '1.0.0').trim();
const versionDefine = { __TIANGONG_VERSION__: JSON.stringify(pkgVersion) };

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

/**
 * 从 skills/test-craft/SKILL.md 单源编译宿主版 Test Craft 技能（剥离 AG 专属蓝图字段）
 */
export function compileTestCraftSkill(rawText, host) {
  let out = String(rawText || '');
  out = out.replaceAll('dist/blueprint-cli.mjs', 'dist/verification-cli.mjs');
  out = out.replace(/（多成员编排下由 `freeze` 切片冻结并登记至蓝图 `charterFiles` \/ `readingPlan`）/g, '（团队共享并纳入版本控制）');
  out = out.replace(/、切片级 `verifyCmd`/g, '');
  out = out.replace(/阶段合流 `land\.regressionCmd`、/g, '阶段合流、');
  out = out.replace(/或挂到多切片 `verifyCmd`/g, '');
  out = out.replace(/同一阶段内 `verifyCmd`、`verify\.entryPoints`、`requirements\[\]\.command` 与 `land\.regressionCmd` 若指向同一测试集，必须保持字面命令完全一致（或切片降级为 T0、阶段关门跑 1 次 T1），杜绝因字面差异无法复用回执而重复空跑/g, '同一变更在同一快照下不应反复用不同参数包装运行同一套重型全量测试，应保持命令口径一致并在合流关门统一跑 1 次 T1');
  if (host === 'codex') {
    out = out.replace(/^name:\s*test-craft\s*$/m, 'name: tiangong-test-craft');
    out = out.replaceAll('<PLUGIN_ROOT>', '~/.tiangong/adapters/codex');
  }
  return out;
}

/**
 * 从 skills/ui-craft/SKILL.md 单源编译宿主版 UI Craft 技能
 */
export function compileUiCraftSkill(rawText, host) {
  let out = String(rawText || '');
  if (host === 'codex') {
    out = out.replace(/^name:\s*ui-craft\s*$/m, 'name: tiangong-ui-craft');
    out = out.replace(
      /（将 `<PLUGIN_ROOT>` 替换为实际插件根目录，兜底 `~\/\.gemini\/config\/plugins\/tiangong`）：\r?\n\s*```powershell\r?\n\s*node "<PLUGIN_ROOT>\/dist\/ui-audit-cli\.mjs" --git-diff --workspace "<项目根>" --text\r?\n\s*```/,
      '（调用本地天工静态扫描 CLI）：\n     ```powershell\n     node "~/.tiangong/adapters/codex/dist/ui-audit-cli.mjs" --git-diff --workspace "<项目根>" --text\n     ```'
    );
    out = out.replace(/`read_file`/g, '读取');
  } else {
    out = out.replace(
      /（将 `<PLUGIN_ROOT>` 替换为实际插件根目录，兜底 `~\/\.gemini\/config\/plugins\/tiangong`）：\r?\n\s*```powershell\r?\n\s*node "<PLUGIN_ROOT>\/dist\/ui-audit-cli\.mjs" --git-diff --workspace "<项目根>" --text\r?\n\s*```/,
      '（将 `<PLUGIN_ROOT>` 替换为本插件安装目录）：\n     ```powershell\n     node "<PLUGIN_ROOT>/dist/ui-audit-cli.mjs" --git-diff --workspace "<项目根>" --text\n     ```'
    );
    out = out.replace(/`read_file`/g, '`Read`');
  }
  return out;
}

/**
 * 从 skills/review/SKILL.md 单源编译宿主版 Review 技能
 */
export function compileReviewSkill(rawText, host) {
  let out = String(rawText || '');
  const isCodex = host === 'codex';
  const pluginPlaceholder = isCodex ? '~/.tiangong/adapters/codex' : '<PLUGIN_ROOT>';

  if (isCodex) {
    out = out.replace(/^name:\s*review\s*$/m, 'name: tiangong-review');
  }

  out = out.replace(
    /description: .*/,
    'description: 天工统一代码审查技能（手动 /review 与日常中大型实质改动提交/收尾前必审共用）。基于正交对抗多专家盲审、既有代码耦合检查、高信噪比证据门槛与项目自检清单沉淀，专门拦截单测与构建覆盖不到的竞态、跨脚本冲突、门禁链遗漏与边界暗病。'
  );
  out = out.replace(
    /本技能是天工所有场景（日常单会话、`git commit` 前、手动 `\/review`、以及 `\/swarm` 的 Review 阶段）的唯一审查规范源。/,
    '本技能是天工所有场景（日常开发、`git commit` 前、以及手动 `/review`）的唯一审查规范源。'
  );
  out = out.replace(/- \*\*日常非 `\/swarm` 开发（默认静默开启）\*\*/g, '- **日常开发（默认开启）**');
  out = out.replace(/^- \*\*`\/swarm` 的 Review 阶段\*\*：.*\r?\n/m, '');
  out = out.replace(/；低配额保护区自动豁免，避免与禁新派子代理冲突。/, '。');
  out = out.replace(/，若存在蓝图 `acceptanceCriteria`（原始需求锚点）则逐条核查防需求漏做或改偏/, '，若存在原始需求文档或验收标准则逐条核查防需求漏做或改偏');

  if (isCodex) {
    out = out.replace(
      /优先调用 `invoke_subagent\(TypeName: "research", Model: "flash"\)`（涉及核心资金\/安全\/极复杂状态机时可用 `inherit`）并行盲审，\*\*Role 带有明确审查标识\*\*/,
      '优先调用 `spawn_agent`（配合内置只读 `review-agent` 技能，严禁修改文件或提交）并行盲审，**显式标注审查专家角色**'
    );
    out = out.replace(
      /- \*\*只读审查红线（严禁执行脚本\/单测）\*\*：日常盲审子代理（`research` 或首行带 `\[readonly\]` 的 `self`）仅使用 `read_file`、`fast_batch_search`、`codegraph_explore` 或白名单只读 `git diff\/status\/show\/log` 取证，\*\*严禁调用 `run_command` 执行 `node -e` \/ `node --test` \/ PowerShell 脚本或任何写操作\*\*（否则整轮只读审查证据会被门禁判定非只读并作废；需实跑复现或验证的命令交回主会话执行）。(?:独立盲审不以 `run_workflow` 充当完成凭证；通过 `run_workflow` 改动业务源码的改动同样纳入盲审与实机验证。)?/,
      '- **只读审查红线（严禁执行脚本/单测）**：盲审子代理仅读取源码与白名单只读 `git diff/status/show/log` 取证，**严禁执行 `node -e` / `node --test` / PowerShell 脚本、修改任何文件、创建提交或任何写操作**；需要实跑复现或验证的命令交回主会话执行。'
    );
    out = out.replace(
      /仅在用户显式指定审查设计文档（如 `\/review <方案或规格路径>`）或大型架构\/复杂 Swarm 蓝图存在高风险分叉时/,
      '仅在用户显式指定审查设计文档（如 `/review <方案或规格路径>`）或大型架构方案存在高风险分叉时'
    );
    out = out.replace(
      /派出 \*\*1 名零历史上下文只读子代理\*\*（`TypeName: "research"`, `Model: "flash"`，复杂架构可用 `inherit`，`Role: "Spec Blind Reviewer"`）/,
      '派出 **1 名零历史上下文只读子代理**（`spawn_agent` 配合只读 `review-agent`，角色 `Spec Blind Reviewer`）'
    );
  } else {
    out = out.replace(
      /优先调用 `invoke_subagent\(TypeName: "research", Model: "flash"\)`（涉及核心资金\/安全\/极复杂状态机时可用 `inherit`）并行盲审，\*\*Role 带有明确审查标识\*\*/,
      '优先调用 `Agent` 工具（指定 `subagent_type: "tiangong-reviewer"` 或只读 `Explore` 子代理）并行盲审，**description 带有明确审查标识**'
    );
    out = out.replace(
      /- \*\*只读审查红线（严禁执行脚本\/单测）\*\*：日常盲审子代理（`research` 或首行带 `\[readonly\]` 的 `self`）仅使用 `read_file`、`fast_batch_search`、`codegraph_explore` 或白名单只读 `git diff\/status\/show\/log` 取证，\*\*严禁调用 `run_command` 执行 `node -e` \/ `node --test` \/ PowerShell 脚本或任何写操作\*\*（否则整轮只读审查证据会被门禁判定非只读并作废；需实跑复现或验证的命令交回主会话执行）。(?:独立盲审不以 `run_workflow` 充当完成凭证；通过 `run_workflow` 改动业务源码的改动同样纳入盲审与实机验证。)?/,
      '- **只读审查红线（严禁执行脚本/单测）**：盲审子代理（`tiangong-reviewer` / `Explore`）仅使用只读文件读取、搜索与白名单只读 `git diff/status/show/log` 取证，**严禁执行 `node -e` / `node --test` / PowerShell 脚本、修改任何文件或创建提交**；需要实跑复现或验证的命令交回主会话执行。'
    );
    out = out.replace(
      /仅在用户显式指定审查设计文档（如 `\/review <方案或规格路径>`）或大型架构\/复杂 Swarm 蓝图存在高风险分叉时/,
      '仅在用户显式指定审查设计文档（如 `/review <方案或规格路径>`）或大型架构方案存在高风险分叉时'
    );
    out = out.replace(
      /派出 \*\*1 名零历史上下文只读子代理\*\*（`TypeName: "research"`, `Model: "flash"`，复杂架构可用 `inherit`，`Role: "Spec Blind Reviewer"`）/,
      '派出 **1 名零历史上下文只读子代理**（`Agent` 指定 `subagent_type: "tiangong-reviewer"`，角色 `Spec Blind Reviewer`）'
    );
  }

  out = out.replace(
    /（`<PLUGIN_ROOT>` 兜底 `~\/\.gemini\/config\/plugins\/tiangong`）/g,
    isCodex ? '（位于 `~/.tiangong/adapters/codex`）' : '（将 `<PLUGIN_ROOT>` 替换为本插件安装目录）'
  );
  out = out.replace(/node "<PLUGIN_ROOT>\/dist\/ui-audit-cli\.mjs"/g, `node "${pluginPlaceholder}/dist/ui-audit-cli.mjs"`);
  out = out.replace(/node "<PLUGIN_ROOT>\/dist\/hygiene-audit-cli\.mjs"/g, `node "${pluginPlaceholder}/dist/hygiene-audit-cli.mjs"`);
  out = out.replace(/`read_file`/g, isCodex ? '读取原文件' : '`Read`');
  out = out.replace(
    /；任何实际编写代码或获得受控修复授权的成员均不得自行放行其修改成果（多人工程编排须交由全新独立工程师在当前快照上复核；单会话小范围定点修后须重核 `git diff`、构建测试与实机边界）。/,
    '；若根据审查结果再次修改实质代码，不得跳过复核直接放行，须重核 `git diff`、构建测试与实机边界。'
  );
  out = out.replace(
    /Swarm 模式下因原生公告板共享，独立性如实标注为新建成员独立复核（`new_member_independent_review`），不宣称绝对物理信息隔离。/,
    '复核子代理仅接收原始需求、最新 diff 与相关上下游源码，避免继承旧偏见。'
  );

  return out;
}

function buildClaudeReviewerAgentMd() {
  return [
    '---',
    'name: tiangong-reviewer',
    'description: 天工正交对抗只读代码盲审专家。仅在只读取证后输出高信噪比缺陷清单（file:line + 触发序列 + 运行时后果），严禁修改任何文件或提交代码。',
    'tools: Read, Grep, Glob, Bash',
    '---',
    '',
    '# 天工只读代码盲审专家（tiangong-reviewer）',
    '',
    '你是独立的只读代码审查专家，专门拦截单测与构建覆盖不到的竞态、既有代码耦合冲突、门禁链遗漏、前端工程硬伤与静默失败。',
    '',
    '## 严格约束',
    '- **严禁写操作**：绝对禁止修改文件、写临时脚本、执行 `git add` / `git commit` 或任何变更状态的命令；`Bash` 仅限只读 `git diff`、`git status`、`git show`、`git log` 与只读静态扫描 CLI。',
    '- **既有耦合必查**：不只看 diff 本身，同步读取同一调用链、事件总线、共享状态或配置上下游中「未修改但强耦合的既有文件」。',
    '- **四要素证据门槛**：每条发现必须同时具备：① 级别（Critical / Major / Minor）；② 精确 `file:line`；③ 具体可复现触发序列；④ 真实运行时后果。未从源码证实的猜测直接丢弃。',
    '- **覆盖账防假清零**：汇报末尾列出本次检查的改动文件及状态（`inspected / inapplicable / blocked`），并分栏写清「已验证」与「未验证边界」。',
    ''
  ].join('\n');
}

function buildClaudeHooksJson() {
  const mkCmd = (ev) => `node "\${CLAUDE_PLUGIN_ROOT}/dist/claude-hook.mjs" ${ev}`;
  return {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: mkCmd('SessionStart'),
              timeout: 8
            }
          ]
        }
      ],
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: 'command',
              command: mkCmd('UserPromptSubmit'),
              timeout: 8
            }
          ]
        }
      ],
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: mkCmd('PreToolUse'),
              timeout: 12
            }
          ]
        }
      ],
      PostToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: mkCmd('PostToolUse'),
              timeout: 8
            }
          ]
        }
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: mkCmd('Stop'),
              timeout: 15
            }
          ]
        }
      ]
    }
  };
}

function buildCodexHooksTemplate() {
  const mkCmd = (ev) => `node "{{TIANGONG_CODEX_ROOT}}/dist/codex-hook.mjs" ${ev}`;
  return {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: mkCmd('SessionStart'),
              timeout: 8,
              statusMessage: 'TianGong Guard SessionStart'
            }
          ]
        }
      ],
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: 'command',
              command: mkCmd('UserPromptSubmit'),
              timeout: 8,
              statusMessage: 'TianGong Guard Prompt Check'
            }
          ]
        }
      ],
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: mkCmd('PreToolUse'),
              timeout: 12,
              statusMessage: 'TianGong Guard Safety & Commit Gate'
            }
          ]
        }
      ],
      PostToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: mkCmd('PostToolUse'),
              timeout: 8
            }
          ]
        }
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: mkCmd('Stop'),
              timeout: 15,
              statusMessage: 'TianGong Guard Review & Live Verify Gate'
            }
          ]
        }
      ]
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
  const effectiveTargetsRoot = options.outRoot ? resolve(options.outRoot) : targetsRoot;
  const targetClaudeOut = join(effectiveTargetsRoot, 'claude-plugin');
  const targetCodexOut = join(effectiveTargetsRoot, 'codex-bundle');

  rmSync(targetClaudeOut, { recursive: true, force: true });
  rmSync(targetCodexOut, { recursive: true, force: true });
  ensureDir(targetClaudeOut);
  ensureDir(targetCodexOut);

  const portableRules = readFileSync(join(rootDir, 'rules', 'portable-core.md'), 'utf8').replace(/^\uFEFF/, '').trim();
  const uiCraftRaw = readFileSync(join(rootDir, 'skills', 'ui-craft', 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '');
  const lexiconSrc = join(rootDir, 'skills', 'ui-craft', 'references', 'lexicon.md');
  const reviewRaw = readFileSync(join(rootDir, 'skills', 'review', 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '');
  const testCraftRaw = readFileSync(join(rootDir, 'skills', 'test-craft', 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '');

  // === 1. 构建 Claude 桌面端插件产物 ===
  writeJson(join(targetClaudeOut, '.claude-plugin', 'plugin.json'), {
    name: 'tiangong-guard',
    version: pkgVersion,
    description: '天工（TianGong）跨宿主工程质量、前端 UI 工艺与安全门禁插件（无记忆/配额模块，复用 Claude 官方能力）',
    author: { name: 'TianGong' },
    skills: './skills/',
    keywords: ['tiangong', 'ui-craft', 'code-review', 'live-verification', 'safety-fence']
  });
  writeJson(join(targetClaudeOut, 'hooks', 'hooks.json'), buildClaudeHooksJson());
  writeUtf8(join(targetClaudeOut, 'agents', 'tiangong-reviewer.md'), buildClaudeReviewerAgentMd());
  writeUtf8(join(targetClaudeOut, 'rules', 'portable-core.md'), portableRules + '\n');
  writeUtf8(join(targetClaudeOut, 'skills', 'ui-craft', 'SKILL.md'), compileUiCraftSkill(uiCraftRaw, 'claude'));
  ensureDir(join(targetClaudeOut, 'skills', 'ui-craft', 'references'));
  copyFileSync(lexiconSrc, join(targetClaudeOut, 'skills', 'ui-craft', 'references', 'lexicon.md'));
  writeUtf8(join(targetClaudeOut, 'skills', 'review', 'SKILL.md'), compileReviewSkill(reviewRaw, 'claude'));
  writeUtf8(join(targetClaudeOut, 'skills', 'test-craft', 'SKILL.md'), compileTestCraftSkill(testCraftRaw, 'claude'));

  // === 2. 构建 Codex 桌面端安装包产物 ===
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
  writeUtf8(join(targetCodexOut, 'skills', 'tiangong-ui-craft', 'SKILL.md'), compileUiCraftSkill(uiCraftRaw, 'codex'));
  ensureDir(join(targetCodexOut, 'skills', 'tiangong-ui-craft', 'references'));
  copyFileSync(lexiconSrc, join(targetCodexOut, 'skills', 'tiangong-ui-craft', 'references', 'lexicon.md'));
  writeUtf8(join(targetCodexOut, 'skills', 'tiangong-review', 'SKILL.md'), compileReviewSkill(reviewRaw, 'codex'));
  writeUtf8(join(targetCodexOut, 'skills', 'tiangong-test-craft', 'SKILL.md'), compileTestCraftSkill(testCraftRaw, 'codex'));

  // === 3. 打包自包含运行时入口与 3 个零依赖静态/选测 CLI ===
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
    ['src/cli/verification-cli.mjs', 'verification-cli.mjs']
  ];
  for (const [srcRel, outName] of sharedClis) {
    const claudeCliPath = join(targetClaudeOut, 'dist', outName);
    await bundleNodeEsm(join(rootDir, srcRel), claudeCliPath);
    ensureDir(join(targetCodexOut, 'dist'));
    copyFileSync(claudeCliPath, join(targetCodexOut, 'dist', outName));
  }

  // === 4. 产物防 AG 词泄露自检 ===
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
