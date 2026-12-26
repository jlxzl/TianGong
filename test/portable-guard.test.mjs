/**
 * 天工跨宿主轻量质量与工艺版（Claude 桌面端 + Codex 桌面端）全链路单测与集成测试
 * - 全部使用独立临时目录（dataDir / repo / CodexHome / TiangongHome / outRoot），绝不污染本机真实配置或仓库 dist/targets/
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runClaudeHookAdapter } from '../src/adapters/claude-desktop/hook-entry.mjs';
import { runCodexHookAdapter } from '../src/adapters/codex-desktop/hook-entry.mjs';
import { handlePortableHookEvent } from '../src/portable/engine.mjs';
import { loadGuardSettings } from '../src/portable/guard-settings.mjs';
import {
  detectReadOnlyReviewSignal,
  detectVerificationSignal,
  parseApplyPatchTargets,
  readSessionLedger
} from '../src/portable/ledger.mjs';
import { hasCompleteDegradedDisclosure } from '../src/portable/live-verification-core.mjs';
import { buildAllTargets } from '../scripts/build-targets.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeTempEnv(t, prefix = 'tg-portable-test-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(base, 'guard-data');
  const repoDir = join(base, 'repo');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  t.after(() => {
    try { rmSync(base, { recursive: true, force: true }); } catch {}
  });
  return { base, dataDir, repoDir };
}

function initGitRepo(repoDir) {
  execFileSync('git', ['-C', repoDir, 'init', '-q'], { stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'], { stdio: 'ignore', windowsHide: true });
  writeFileSync(join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'init'], { stdio: 'ignore', windowsHide: true });
}

test('guard-settings: 支持 ~/.tiangong/guard-settings.json 真实生效且损坏 JSON Fail-Open', (t) => {
  const { base, dataDir, repoDir } = makeTempEnv(t);
  const fakeHome = join(base, 'fake-tg-home');
  mkdirSync(fakeHome, { recursive: true });

  // 验证 engine.mjs 透传 tiangongHome 时读取 <tiangongHome>/guard-settings.json，而非被默认 guard-data 遮蔽
  writeFileSync(join(fakeHome, 'guard-settings.json'), JSON.stringify({
    safetyFence: { enabled: false }
  }), 'utf8');
  const allowedByHomeCfg = handlePortableHookEvent('codex', 'PreToolUse', {
    session_id: 'cfg-test-1',
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git push --force origin main' }
  }, { tiangongHome: fakeHome });
  assert.equal(allowedByHomeCfg.action, 'allow');

  // 损坏 JSON 回退默认值
  const badPath = join(dataDir, 'guard-settings.json');
  writeFileSync(badPath, '{broken json', 'utf8');
  const fallback = loadGuardSettings({ dataDir });
  assert.equal(fallback.enabled, true);
  assert.equal(fallback.dailyReview.minFiles, 3);
  assert.equal(fallback.dailyReview.minLines, 60);
});

test('ledger: 解析 apply_patch、严格识别只读审查/实机验证并过滤失败与静态 CLI', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/app.mjs',
    '+export const a = 1;',
    '+export const b = 2;',
    '*** Update File: src/ui/Panel.tsx',
    '@@',
    '-const x = 1;',
    '+const x = 2;',
    '*** End Patch'
  ].join('\n');
  const targets = parseApplyPatchTargets(patch, '', '/tmp/demo');
  assert.equal(targets.length, 2);
  assert.ok(targets[0].path.endsWith('/src/app.mjs'));
  assert.equal(targets[0].estimatedLines, 2);

  // 合格只读审查识别
  assert.ok(detectReadOnlyReviewSignal('Agent', { subagent_type: 'tiangong-reviewer', prompt: '盲审 git diff' }, 'No findings'));
  assert.ok(detectReadOnlyReviewSignal('spawn_agent', { skill: 'review-agent', instructions: 'review diff read-only' }, 'ok'));
  // 反例：普通 Explore 查找配置不得绕过审查门禁
  assert.equal(detectReadOnlyReviewSignal('Agent', { subagent_type: 'Explore', prompt: '查找数据库连接配置在哪个文件' }, 'found config.json'), null);
  // 反例：失败的审查子代理（含超长错误输出）与失败的 codex review 均不得计入
  assert.equal(detectReadOnlyReviewSignal('Agent', { subagent_type: 'tiangong-reviewer', prompt: '盲审' }, 'Error: ' + 'x'.repeat(240)), null);
  assert.equal(detectReadOnlyReviewSignal('Bash', { command: 'codex review' }, 'Exit code 1\nfailed'), null);
  assert.equal(detectReadOnlyReviewSignal('Agent', { subagent_type: 'general-purpose', prompt: 'implement the feature and edit files' }, 'ok'), null);

  // 实机验证分级：静态审计 CLI 必须归入 build_or_unit（不得绕过 live-verification）
  assert.equal(detectVerificationSignal('Bash', { command: 'node "C:/Users/example/.tiangong/adapters/codex/dist/ui-audit-cli.mjs" --git-diff --text' }, 'Exit code: 0')?.kind, 'build_or_unit');
  assert.equal(detectVerificationSignal('Bash', { command: 'node "dist/hygiene-audit-cli.mjs" --staged --text' }, 'Exit code: 0')?.kind, 'build_or_unit');
  assert.equal(detectVerificationSignal('Bash', { command: 'node "dist/verification-cli.mjs" test-plan --compact' }, 'Exit code: 0')?.kind, 'build_or_unit');
  assert.equal(detectVerificationSignal('Bash', { command: 'npm test' }, 'Exit code: 0')?.kind, 'build_or_unit');
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, 'Exit code: 0')?.kind, 'live');
  // 各种失败返回格式一律不计入（含对象 error 键与多段 content 数组），且不误杀正常盲审正文与 exitCode:0 的 stderr 警告
  assert.equal(detectReadOnlyReviewSignal('Agent', { subagent_type: 'tiangong-reviewer', prompt: '盲审' }, { content: 'Error: subagent timeout' }), null);
  assert.equal(detectReadOnlyReviewSignal('Agent', { subagent_type: 'tiangong-reviewer', prompt: '盲审' }, { error: 'timeout' }), null);
  assert.equal(detectReadOnlyReviewSignal('Agent', { subagent_type: 'tiangong-reviewer', prompt: '盲审' }, { content: [{ text: 'ok' }, { text: 'Error: fail' }] }), null);
  assert.ok(detectReadOnlyReviewSignal('Agent', { subagent_type: 'tiangong-reviewer', prompt: '盲审' }, 'Error handling passed: verified PreToolUse returns exit code 2 on deny.'));
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, { exitCode: 0, stderr: 'Error: non-fatal deprecation', stdout: 'PASS' })?.kind, 'live');
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, { exitCode: '', content: 'Error: crash' }), null);
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, { content: 'Failed: to connect' }), null);
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, 'Exit code 1'), null);
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, 'Command exited with code 2'), null);
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, { is_error: true, stdout: '' }), null);
  assert.equal(detectVerificationSignal('Bash', { command: 'node dist/app.mjs --health' }, { exit_code: 1 }), null);
  // 浏览器工具：导航有效（含 HTTP 200 statusCode），纯关闭标签页或报错（含 HTTP 500）无效
  assert.equal(detectVerificationSignal('mcp__playwright__browser_navigate', { url: 'http://localhost:3000' }, 'ok')?.kind, 'live');
  assert.equal(detectVerificationSignal('mcp__playwright__browser_navigate', { url: 'http://localhost:3000' }, { statusCode: 200, text: 'OK' })?.kind, 'live');
  assert.equal(detectVerificationSignal('mcp__playwright__browser_navigate', { url: 'http://localhost:3000' }, { statusCode: 500, text: 'Internal Error' }), null);
  assert.equal(detectVerificationSignal('mcp__playwright__browser_close', {}, 'ok'), null);
  assert.equal(detectVerificationSignal('mcp__playwright__browser_navigate', { url: 'http://localhost:3000' }, { isError: true }), null);
});

test('PreToolUse 安全围栏：拦截危险命令、支持 #allow-danger、子代理亦受保护', (t) => {
  const { dataDir, repoDir } = makeTempEnv(t);
  const sid = 'sess-sf-1';

  const r1 = runCodexHookAdapter('PreToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git push --force origin main' }
  }, { dataDir });
  assert.equal(r1.exitCode, 2);
  assert.match(r1.stderr, /#allow-danger/);

  const rSub = runClaudeHookAdapter('PreToolUse', {
    session_id: sid,
    parent_session_id: 'parent-1',
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'cat ~/.ssh/id_rsa' }
  }, { dataDir });
  assert.equal(rSub.exitCode, 2);

  runCodexHookAdapter('UserPromptSubmit', {
    session_id: sid,
    cwd: repoDir,
    prompt: '确认强推测试分支 #allow-danger'
  }, { dataDir });
  const r2 = runCodexHookAdapter('PreToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git push --force origin feature-test' }
  }, { dataDir });
  assert.equal(r2.exitCode, 0);
});

test('PreToolUse 仓库卫生门禁与 2 文件小提交不误双倍计数', (t) => {
  const { dataDir, repoDir } = makeTempEnv(t);
  initGitRepo(repoDir);
  mkdirSync(join(repoDir, 'src'), { recursive: true });

  // 1. 仅提交 2 个小实质文件（<60 行），相对/绝对路径归一后不得双倍计成 4 个文件而误拦
  const sidSmall = 'sess-small-commit';
  writeFileSync(join(repoDir, 'src', 'm1.mjs'), 'export const m1 = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'm2.mjs'), 'export const m2 = 2;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'src/m1.mjs', 'src/m2.mjs'], { stdio: 'ignore', windowsHide: true });
  runClaudeHookAdapter('UserPromptSubmit', { session_id: sidSmall, cwd: repoDir, prompt: '小修两个文件' }, { dataDir });
  const smallCommit = runClaudeHookAdapter('PreToolUse', {
    session_id: sidSmall,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "fix: two small files"' }
  }, { dataDir });
  assert.equal(smallCommit.exitCode, 0, '2 个小文件提交不应被误计成 4 个文件拦截');
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'fix: two small files'], { stdio: 'ignore', windowsHide: true });

  // 2. 暂存带 BOM 的 JSON 被仓库卫生门禁拦截，#skip-hygiene 放行
  const sidHyg = 'sess-hyg-1';
  const badJsonPath = join(repoDir, 'config.json');
  writeFileSync(badJsonPath, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"ok":true}\n', 'utf8')]));
  execFileSync('git', ['-C', repoDir, 'add', 'config.json'], { stdio: 'ignore', windowsHide: true });

  runClaudeHookAdapter('UserPromptSubmit', { session_id: sidHyg, cwd: repoDir, prompt: '提交配置' }, { dataDir });
  const blocked = runClaudeHookAdapter('PreToolUse', {
    session_id: sidHyg,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "add config"' }
  }, { dataDir });
  assert.equal(blocked.exitCode, 2);
  assert.match(blocked.stderr, /天工仓库卫生门禁/);
  assert.match(blocked.stderr, /#skip-hygiene/);

  const sidHyg2 = 'sess-hyg-2';
  runClaudeHookAdapter('UserPromptSubmit', { session_id: sidHyg2, cwd: repoDir, prompt: '强制提交 #skip-hygiene' }, { dataDir });
  const allowed = runClaudeHookAdapter('PreToolUse', {
    session_id: sidHyg2,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "add config"' }
  }, { dataDir });
  assert.equal(allowed.exitCode, 0);
});

test('日常审查 + 实机验证双出口闭环：含前端扫描线索 -> 补盲审/实测真放行 -> 审后再改失效 -> 防死循环', (t) => {
  const { dataDir, repoDir } = makeTempEnv(t);
  initGitRepo(repoDir);
  mkdirSync(join(repoDir, 'src', 'ui'), { recursive: true });
  mkdirSync(join(repoDir, 'docs'), { recursive: true });
  writeFileSync(join(repoDir, 'docs', 'review-checklist.md'), '# Checklist\n- 检查边界\n', 'utf8');

  const sid = 'sess-flow-1';
  let now = 1797740000000;

  handlePortableHookEvent('claude', 'UserPromptSubmit', {
    session_id: sid,
    cwd: repoDir,
    prompt: '实现业务模块与样式'
  }, { dataDir, now: (now += 1000) });

  // 写入 2 个业务 JS + 1 个含硬伤（transition: all / outline: none）的 CSS 文件
  for (const name of ['a.mjs', 'b.mjs']) {
    const f = join(repoDir, 'src', name);
    writeFileSync(f, `export const ${name[0]} = 1;\n`, 'utf8');
    handlePortableHookEvent('claude', 'PostToolUse', {
      session_id: sid,
      cwd: repoDir,
      tool_name: 'Write',
      tool_input: { file_path: f, content: `export const ${name[0]} = 1;\n` },
      tool_response: 'ok'
    }, { dataDir, now: (now += 1000) });
  }
  const cssFile = join(repoDir, 'src', 'ui', 'panel.css');
  const badCss = '.btn { transition: all 0.2s; outline: none; }\n';
  writeFileSync(cssFile, badCss, 'utf8');
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Write',
    tool_input: { file_path: cssFile, content: badCss },
    tool_response: 'ok'
  }, { dataDir, now: (now += 1000) });

  // 仅跑静态扫描与单测不足以替代实机验证
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'node "dist/ui-audit-cli.mjs" --git-diff --text' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: (now += 1000) });

  // 提交前被日常审查门禁拦截，且命中前端静态扫描线索与项目自检清单
  execFileSync('git', ['-C', repoDir, 'add', 'src'], { stdio: 'ignore', windowsHide: true });
  const commitBlocked = runClaudeHookAdapter('PreToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "feat: modules and ui"' }
  }, { dataDir, now: (now += 1000) });
  assert.equal(commitBlocked.exitCode, 2);
  assert.match(commitBlocked.stderr, /天工日常代码审查门禁/);
  assert.match(commitBlocked.stderr, /review-checklist\.md/);
  assert.match(commitBlocked.stderr, /前端静态扫描命中/);
  assert.match(commitBlocked.stderr, /无阻断缺陷 \/ 通过/);
  assert.match(commitBlocked.stderr, /最多 2 轮收敛/);

  // Stop 同时拦截审查 + 实机验证
  const stopBlocked = runClaudeHookAdapter('Stop', {
    session_id: sid,
    cwd: repoDir,
    stop_hook_active: false,
    last_assistant_message: '全部改好了。'
  }, { dataDir, now: (now += 1000) });
  const stopJson = JSON.parse(stopBlocked.stdout);
  assert.equal(stopJson.decision, 'block');
  assert.match(stopJson.reason, /两项缺口/);
  assert.match(stopJson.reason, /天工实机流程验证门禁/);

  // 防死循环：stop_hook_active=true 立即放行
  assert.equal(runClaudeHookAdapter('Stop', {
    session_id: sid,
    cwd: repoDir,
    stop_hook_active: true,
    last_assistant_message: '续跑完成'
  }, { dataDir, now: (now += 1000) }).stdout, '');

  // 补齐只读盲审 + 真实入口实机验证 -> 显式断言 git commit 与 Stop 均真实放行！
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'tiangong-reviewer', prompt: '盲审本次改动' },
    tool_response: '0 Critical / 0 Major / 0 Minor'
  }, { dataDir, now: (now += 1000) });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'node src/a.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: (now += 1000) });

  // 用新会话同逻辑（不依赖旧 epoch 去重）验证补审+真测确实放行
  const commitAfterVerify = runClaudeHookAdapter('PreToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "feat: verified"' }
  }, { dataDir, now: (now += 1000) });
  assert.equal(commitAfterVerify.exitCode, 0, '补齐只读盲审后 git commit 应放行');
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'feat: verified'], { stdio: 'ignore', windowsHide: true });
  // 记录首次 git commit 成功水位 -> 下一轮仅改 1 文件 1 行提交不得被旧 3 文件误拦！
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "feat: verified"' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: (now += 1000) });
  const tinyFollowup = join(repoDir, 'src', 'tiny.mjs');
  writeFileSync(tinyFollowup, 'export const t = 1;\n', 'utf8');
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Write',
    tool_input: { file_path: tinyFollowup, content: 'export const t = 1;\n' },
    tool_response: 'ok'
  }, { dataDir, now: (now += 1000) });
  execFileSync('git', ['-C', repoDir, 'add', 'src/tiny.mjs'], { stdio: 'ignore', windowsHide: true });
  const tinyCommit = runClaudeHookAdapter('PreToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "chore: tiny 1-file fix"' }
  }, { dataDir, now: (now += 1000) });
  assert.equal(tinyCommit.exitCode, 0, '首次提交成功后，后续 1 文件小提交不得累积旧 commits 误拦');
  execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'chore: tiny 1-file fix'], { stdio: 'ignore', windowsHide: true });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "chore: tiny 1-file fix"' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: (now += 1000) });

  // 审查后又修改了实质代码 -> 旧审查与旧真测均失效，新 writeEpoch 重新拦截！
  const fA = join(repoDir, 'src', 'a.mjs');
  writeFileSync(fA, 'export const a = 2;\n', 'utf8');
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Edit',
    tool_input: { file_path: fA, old_string: 'a = 1', new_string: 'a = 2' },
    tool_response: 'ok'
  }, { dataDir, now: (now += 1000) });

  const stopReBlocked = runClaudeHookAdapter('Stop', {
    session_id: sid,
    cwd: repoDir,
    stop_hook_active: false,
    last_assistant_message: '又改了一处。'
  }, { dataDir, now: (now += 1000) });
  const reJson = JSON.parse(stopReBlocked.stdout);
  assert.equal(reJson.decision, 'block');
  assert.match(reJson.reason, /上次审查后又修改了实质源码/);

  // 再次补审 + 真测 -> Stop 真实放行（新 epoch 未消耗去重键）
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'tiangong-reviewer', prompt: '复核最新改动' },
    tool_response: 'PASS'
  }, { dataDir, now: (now += 1000) });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'node src/a.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: (now += 1000) });
  // 写入一次新改动到非实质文件不影响，对当前 epoch4 应直接放行
  const fA2 = join(repoDir, 'src', 'a.mjs');
  writeFileSync(fA2, 'export const a = 3;\n', 'utf8');
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Edit',
    tool_input: { file_path: fA2, old_string: 'a = 2', new_string: 'a = 3' },
    tool_response: 'ok'
  }, { dataDir, now: (now += 1000) });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'tiangong-reviewer', prompt: '最终复核' },
    tool_response: 'PASS'
  }, { dataDir, now: (now += 1000) });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'node src/a.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: (now += 1000) });
  const stopCleanPass = runClaudeHookAdapter('Stop', {
    session_id: sid,
    cwd: repoDir,
    stop_hook_active: false,
    last_assistant_message: '已复核并完成实机运行。'
  }, { dataDir, now: (now += 1000) });
  assert.equal(stopCleanPass.stdout, '', '全新 epoch 在补审并实机验证后 Stop 必须放行');
});

test('Stop 门禁：纯问答不误拦、子目录 Shell 改码保留先审时间戳、严格 4 项降级披露', (t) => {
  const { dataDir, repoDir } = makeTempEnv(t);
  initGitRepo(repoDir);
  mkdirSync(join(repoDir, 'src', 'sub'), { recursive: true });
  for (const name of ['x.mjs', 'y.mjs', 'z.mjs']) {
    writeFileSync(join(repoDir, 'src', name), 'export const v = 1;\n', 'utf8');
  }

  // 1. 纯问答回合在脏仓库下不误拦
  const sidRead = 'sess-readonly-1';
  handlePortableHookEvent('codex', 'UserPromptSubmit', {
    session_id: sidRead,
    cwd: repoDir,
    prompt: '解释一下 src/x.mjs 是做什么的？'
  }, { dataDir });
  assert.equal(runCodexHookAdapter('Stop', {
    session_id: sidRead,
    cwd: repoDir,
    stop_hook_active: false,
    last_assistant_message: '它导出了常量 v。'
  }, { dataDir }).stdout, '');

  // 2. 子目录 Shell 改文件后做真测 -> Stop 不得将写入时间错标为 Stop 时刻导致误拦
  const sidSub = 'sess-subdir-shell';
  const subDir = join(repoDir, 'src', 'sub');
  handlePortableHookEvent('codex', 'UserPromptSubmit', {
    session_id: sidSub,
    cwd: subDir,
    prompt: '通过脚本生成 src/sub/gen.mjs'
  }, { dataDir, now: 10000 });
  writeFileSync(join(subDir, 'gen.mjs'), 'export const g = 1;\n', 'utf8');
  handlePortableHookEvent('codex', 'PostToolUse', {
    session_id: sidSub,
    cwd: subDir,
    tool_name: 'Bash',
    tool_input: { command: 'echo gen > gen.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: 11000 });
  handlePortableHookEvent('codex', 'PostToolUse', {
    session_id: sidSub,
    cwd: subDir,
    tool_name: 'Bash',
    tool_input: { command: 'node gen.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: 12000 });
  // 真测后再跑只读 git status 不得覆写 lastMutatingShellAt 导致误判真测过期
  handlePortableHookEvent('codex', 'PostToolUse', {
    session_id: sidSub,
    cwd: subDir,
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: 12500 });
  assert.equal(runCodexHookAdapter('Stop', {
    session_id: sidSub,
    cwd: subDir,
    stop_hook_active: false,
    last_assistant_message: '已运行 gen.mjs 验证通过。'
  }, { dataDir, now: 13000 }).stdout, '');

  // 2b. 反例：换行多命令与单管道命令（如 git status\nnode write.mjs）不得视作纯只读而忽略改码时间
  const sidPipe = 'sess-pipe-shell';
  handlePortableHookEvent('codex', 'UserPromptSubmit', {
    session_id: sidPipe,
    cwd: subDir,
    prompt: '写文件并跑多行命令'
  }, { dataDir, now: 15000 });
  handlePortableHookEvent('codex', 'PostToolUse', {
    session_id: sidPipe,
    cwd: subDir,
    tool_name: 'Bash',
    tool_input: { command: 'node gen.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: 16000 });
  writeFileSync(join(subDir, 'gen2.mjs'), 'export const g2 = 1;\n', 'utf8');
  handlePortableHookEvent('codex', 'PostToolUse', {
    session_id: sidPipe,
    cwd: subDir,
    tool_name: 'Bash',
    tool_input: { command: 'git status\ncat gen.mjs | tee gen2.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir, now: 17000 });
  const pipeStop = runCodexHookAdapter('Stop', {
    session_id: sidPipe,
    cwd: subDir,
    stop_hook_active: false,
    last_assistant_message: '改好了。'
  }, { dataDir, now: 18000 });
  assert.equal(JSON.parse(pipeStop.stdout).decision, 'block', '换行/管道命令在真测之后产出新文件应触发实机验证拦截');

  // 3. 严格 4 项降级风险披露检验（泛化 PARTIAL 不通过，完整 4 项通过）
  assert.equal(hasCompleteDegradedDisclosure('由于环境受限，本次未做实机测试。'), false);
  assert.equal(
    hasCompleteDegradedDisclosure('本次 PARTIAL 收尾：仅跑了单测，改了 SQL 配置路径，后续需要外部依赖才能跑通全部流程，请知悉。'),
    false,
    '缺明示降级验证声明头与完整 4 项要素的泛化回复不得放行'
  );
  const fullDisclosure = [
    '## 降级验证与高危风险说明',
    '1. 实际验证层级与替身范围：仅执行了单元测试与构建，使用内存 Mock 替身覆盖核心分支。',
    '2. 仅编译未执行路径：OPC UA 真实重连与数据库写事务路径仅编译未实跑。',
    '3. 编译通过但真跑高危点：SQL 事务锁竞争与序列化字段映射存在运行时风险。',
    '4. 解锁真测前置条件：需要接入本地 PLC 仿真服务与测试库凭据后执行端到端回归。'
  ].join('\n');
  assert.equal(hasCompleteDegradedDisclosure(fullDisclosure), true);

  // 通过 Claude transcript_path 尾读提取完整降级披露放行
  const sidTx = 'sess-tx-1';
  const txPath = join(dataDir, 'claude-transcript.jsonl');
  writeFileSync(txPath, JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: fullDisclosure }] }
  }) + '\n', 'utf8');

  handlePortableHookEvent('claude', 'UserPromptSubmit', {
    session_id: sidTx,
    cwd: repoDir,
    prompt: '修改驱动连接逻辑'
  }, { dataDir, now: 20000 });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sidTx,
    cwd: repoDir,
    tool_name: 'Edit',
    tool_input: { file_path: join(repoDir, 'src', 'x.mjs'), old_string: '1', new_string: '2' },
    tool_response: 'ok'
  }, { dataDir, now: 21000 });

  const txStop = runClaudeHookAdapter('Stop', {
    session_id: sidTx,
    cwd: repoDir,
    stop_hook_active: false,
    transcript_path: txPath
  }, { dataDir, now: 22000 });
  assert.equal(txStop.stdout, '');
});

test('按需唤醒：UI Craft 意图/文件轨迹唤醒（含 DESIGN.md 与 Preset）及 CodeGraph 感知', (t) => {
  const { dataDir, repoDir } = makeTempEnv(t);
  writeFileSync(join(repoDir, 'DESIGN.md'), '# Project Design System\n', 'utf8');
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'wms-admin', dependencies: { 'element-plus': '^2.0.0' } }), 'utf8');
  mkdirSync(join(repoDir, '.codegraph'), { recursive: true });
  writeFileSync(join(repoDir, '.codegraph', 'codegraph.db'), Buffer.from('SQLite format 3\0extra-header-bytes', 'ascii'));

  const sid = 'sess-ui-1';
  const out = runCodexHookAdapter('UserPromptSubmit', {
    session_id: sid,
    cwd: repoDir,
    prompt: '帮我改造首页订单表格页面样式和筛选交互'
  }, { dataDir });
  assert.equal(out.exitCode, 0);
  const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /天工 UI Craft 唤醒/);
  assert.match(ctx, /推荐 Preset：B端PC/);
  assert.match(ctx, /DESIGN\.md/);
  assert.match(ctx, /天工 CodeGraph 已索引/);
  assert.doesNotMatch(ctx, /agy-fast|call_mcp_tool|invoke_subagent/);

  const sid2 = 'sess-ui-2';
  assert.equal(runClaudeHookAdapter('UserPromptSubmit', {
    session_id: sid2,
    cwd: repoDir,
    prompt: '排查数据库 SQL 查询慢的问题 #skip-codegraph'
  }, { dataDir }).stdout, '');

  const postUi1 = runClaudeHookAdapter('PostToolUse', {
    session_id: sid2,
    cwd: repoDir,
    tool_name: 'Edit',
    tool_input: { file_path: join(repoDir, 'src', 'components', 'OrderTable.tsx'), old_string: 'a', new_string: 'b' },
    tool_response: 'ok'
  }, { dataDir });
  assert.match(JSON.parse(postUi1.stdout).hookSpecificOutput.additionalContext, /前端文件轨迹/);

  assert.equal(runClaudeHookAdapter('PostToolUse', {
    session_id: sid2,
    cwd: repoDir,
    tool_name: 'Edit',
    tool_input: { file_path: join(repoDir, 'src', 'components', 'OrderTable.tsx'), old_string: 'b', new_string: 'c' },
    tool_response: 'ok'
  }, { dataDir }).stdout, '');

  assert.equal(readSessionLedger('claude', sid2, { dataDir }).writes.length, 2);
});

test('隔离构建产物与 PS 5.1 安装脚本：含空格路径、无空行 AGENTS、http 钩子、Claude 桩与卸载回滚', async (t) => {
  const { base } = makeTempEnv(t, 'tg-install-test-');
  const isolatedOut = join(base, 'targets-out');
  const { claudeOut, codexOut } = await buildAllTargets({ outRoot: isolatedOut });

  assert.ok(existsSync(join(claudeOut, '.claude-plugin', 'plugin.json')));
  assert.ok(existsSync(join(claudeOut, 'hooks', 'hooks.json')));
  assert.ok(existsSync(join(claudeOut, 'agents', 'tiangong-reviewer.md')));
  assert.ok(existsSync(join(claudeOut, 'dist', 'claude-hook.mjs')));
  assert.ok(existsSync(join(codexOut, 'dist', 'codex-hook.mjs')));
  assert.ok(existsSync(join(codexOut, 'skills', 'tiangong-ui-craft', 'SKILL.md')));
  assert.ok(existsSync(join(codexOut, 'skills', 'tiangong-review', 'SKILL.md')));
  assert.ok(existsSync(join(codexOut, 'skills', 'tiangong-test-craft', 'SKILL.md')));
  assert.ok(existsSync(join(codexOut, 'skills', 'tiangong-skill-craft', 'SKILL.md')));
  assert.ok(existsSync(join(codexOut, 'skills', 'tiangong-skill-craft', 'references', 'eval-playbook.md')));
  assert.ok(existsSync(join(codexOut, 'skills', 'tiangong-repo-watch', 'SKILL.md')));
  assert.ok(existsSync(join(claudeOut, 'skills', 'skill-craft', 'SKILL.md')));
  assert.ok(existsSync(join(claudeOut, 'skills', 'repo-watch', 'SKILL.md')));
  assert.ok(existsSync(join(claudeOut, 'dist', 'skill-audit-cli.mjs')));
  assert.ok(existsSync(join(claudeOut, 'dist', 'repo-watch-cli.mjs')));
  assert.ok(existsSync(join(codexOut, 'dist', 'skill-audit-cli.mjs')));
  assert.ok(existsSync(join(codexOut, 'dist', 'repo-watch-cli.mjs')));

  // 校验跨宿主审查技能与专用审查员已完整对齐反顺从偏置、无重复 ## 4. 且零 AG 词泄露
  const claudeReviewSkill = readFileSync(join(claudeOut, 'skills', 'review', 'SKILL.md'), 'utf8');
  const codexReviewSkill = readFileSync(join(codexOut, 'skills', 'tiangong-review', 'SKILL.md'), 'utf8');
  const claudeReviewerAgent = readFileSync(join(claudeOut, 'agents', 'tiangong-reviewer.md'), 'utf8');
  for (const [label, text] of [['claude review skill', claudeReviewSkill], ['codex review skill', codexReviewSkill]]) {
    assert.equal((text.match(/^## 4\.\s/gm) || []).length, 1, `${label} 必须仅包含唯一一个 ## 4. 节`);
    assert.match(text, /无阻断缺陷 \/ 通过/, `${label} 必须包含允许零发现通过条款`);
    assert.match(text, /第 2 轮/, `${label} 必须包含两轮收敛上限`);
    assert.doesNotMatch(text, />= 2\s*个反向边界用例/, `${label} 不得保留硬性 >= 2 凑数下限`);
    assert.doesNotMatch(text, /\bsend_message\b/, `${label} 不得泄露 AG 专属工具 send_message`);
    assert.doesNotMatch(text, /见第 6 节/, `${label} 不得存在错误章节引用`);
  }
  assert.match(claudeReviewerAgent, /无阻断缺陷 \/ 通过/, 'tiangong-reviewer.md 必须包含反顺从偏置与零发现许可');
  assert.match(claudeReviewerAgent, /\[INTRODUCED\]/, 'tiangong-reviewer.md 四要素必须包含归属标签');
  // 校验两个 .ps1 脚本均含 UTF-8 BOM
  for (const psRel of ['scripts/install-claude.ps1', 'scripts/install-codex.ps1']) {
    const buf = readFileSync(join(REPO_ROOT, psRel));
    assert.equal(buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF, true, `${psRel} 必须带 UTF-8 BOM`);
  }

  if (process.platform !== 'win32') return;

  // 显式使用 Windows PowerShell 5.1 测试兼容边界（含空格路径）
  const ps51 = 'powershell.exe';
  const fakeCodexHome = join(base, 'codex with spaces');
  const fakeTgHome = join(base, 'tiangong with spaces');
  const fakeMarket = join(base, 'market with spaces');
  mkdirSync(fakeCodexHome, { recursive: true });
  mkdirSync(join(fakeMarket, '.claude-plugin'), { recursive: true });

  // 预置带 UTF-8 BOM 且首行即 START 标记（无空行包夹）的 AGENTS.md 与含 http 钩子的 hooks.json
  writeFileSync(
    join(fakeCodexHome, 'AGENTS.md'),
    Buffer.concat([
      Buffer.from([0xEF, 0xBB, 0xBF]),
      Buffer.from('<!-- TIANGONG-GUARD:START -->\n旧块\n<!-- TIANGONG-GUARD:END -->\n行一\n行二\n', 'utf8')
    ])
  );
  writeFileSync(join(fakeCodexHome, 'hooks.json'), JSON.stringify({
    hooks: {
      Stop: [
        { hooks: [{ type: 'http', url: 'http://127.0.0.1:9999/hook' }] },
        { hooks: [{ type: 'command', command: 'echo user-custom-stop' }] }
      ]
    }
  }, null, 2) + '\n', 'utf8');

  const codexScript = join(REPO_ROOT, 'scripts', 'install-codex.ps1');
  for (let i = 0; i < 2; i += 1) {
    const r = spawnSync(ps51, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', codexScript,
      '-CodexHome', fakeCodexHome, '-TiangongHome', fakeTgHome,
      '-SourceDir', codexOut, '-SkipBuild'
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr || r.stdout);
  }

  const agentsAfter = readFileSync(join(fakeCodexHome, 'AGENTS.md'), 'utf8');
  assert.equal(agentsAfter.includes('\r\n'), false, 'AGENTS.md 写入后应保持纯 LF 无混合行尾');
  assert.match(agentsAfter, /行一\n行二/);
  assert.equal((agentsAfter.match(/<!-- TIANGONG-GUARD:START -->/g) || []).length, 1);

  // 校验技能内 CLI 路径已替换为自定义 TiangongHome
  const installedUiSkill = readFileSync(join(fakeCodexHome, 'skills', 'tiangong-ui-craft', 'SKILL.md'), 'utf8');
  assert.ok(installedUiSkill.includes('tiangong with spaces/adapters/codex/dist/ui-audit-cli.mjs'));

  const hooksRawBuf = readFileSync(join(fakeCodexHome, 'hooks.json'));
  assert.notEqual(hooksRawBuf[0], 0xEF, 'hooks.json 严禁带 UTF-8 BOM');
  const hooksAfter = JSON.parse(hooksRawBuf.toString('utf8'));
  assert.equal(hooksAfter.hooks.Stop.length, 3, '应保留 http + custom command + 1 条天工 Stop 钩子');

  // 实跑 hooks.json 里生成的含空格路径命令（通过真实 shell 执行），验证能拉起 Node 并返回 0
  const preCmd = hooksAfter.hooks.PreToolUse[0].hooks[0].command;
  const execHook = spawnSync(preCmd, {
    shell: true,
    input: JSON.stringify({ session_id: 's1', cwd: base, tool_name: 'Bash', tool_input: { command: 'echo ok' } }),
    env: { ...process.env, TIANGONG_GUARD_DATA_DIR: join(base, 'run-data') },
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(execHook.status, 0, execHook.stderr || execHook.stdout);

  // 卸载验证：保留行一/行二不粘连，保留原 http 与 custom command 钩子
  const rUn = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', codexScript,
    '-CodexHome', fakeCodexHome, '-TiangongHome', fakeTgHome, '-Uninstall'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rUn.status, 0, rUn.stderr || rUn.stdout);
  const agentsUn = readFileSync(join(fakeCodexHome, 'AGENTS.md'), 'utf8');
  assert.equal(agentsUn.trim(), '行一\n行二');
  const hooksUn = JSON.parse(readFileSync(join(fakeCodexHome, 'hooks.json'), 'utf8'));
  assert.equal(hooksUn.hooks.Stop.length, 2);
  assert.equal(hooksUn.hooks.PreToolUse, undefined);

  // 测试 hooks.json 为空对象 {} 时不因 StrictMode 崩溃
  writeFileSync(join(fakeCodexHome, 'hooks.json'), '{}\n', 'utf8');
  const rEmptyHooks = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', codexScript,
    '-CodexHome', fakeCodexHome, '-TiangongHome', fakeTgHome,
    '-SourceDir', codexOut, '-SkipBuild'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rEmptyHooks.status, 0, rEmptyHooks.stderr || rEmptyHooks.stdout);

  // 测试 install-claude.ps1：在 PS 5.1 下用假 claude.cmd 桩（stderr+0 与 exit 1）测 -Target local / -Uninstall / -Target market(plugins:null)
  const claudeScript = join(REPO_ROOT, 'scripts', 'install-claude.ps1');
  const okStub = join(base, 'fake-claude-ok.cmd');
  writeFileSync(okStub, '@echo off\r\necho warning on stderr 1>&2\r\necho ok %*\r\nexit /b 0\r\n', 'ascii');
  const failStub = join(base, 'fake-claude-fail.cmd');
  writeFileSync(failStub, '@echo off\r\necho fatal error 1>&2\r\nexit /b 1\r\n', 'ascii');

  const rLocalOk = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', claudeScript,
    '-Target', 'local', '-TiangongHome', fakeTgHome, '-ClaudeExe', okStub,
    '-SourceDir', claudeOut, '-SkipBuild'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rLocalOk.status, 0, rLocalOk.stderr || rLocalOk.stdout);
  assert.ok(existsSync(join(fakeTgHome, 'adapters', 'claude-marketplace', '.claude-plugin', 'marketplace.json')));

  const rLocalFail = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', claudeScript,
    '-Target', 'local', '-TiangongHome', fakeTgHome, '-ClaudeExe', failStub,
    '-SourceDir', claudeOut, '-SkipBuild'
  ], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(rLocalFail.status, 0, 'claude.exe 返回非 0 时安装脚本必须报失败');

  const rClaudeUn = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', claudeScript,
    '-TiangongHome', fakeTgHome, '-ClaudeExe', okStub, '-Uninstall'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rClaudeUn.status, 0, rClaudeUn.stderr || rClaudeUn.stdout);
  assert.equal(existsSync(join(fakeTgHome, 'adapters', 'claude-marketplace')), false);

  // 实跑打包产物 verification-cli.mjs，验证具备真实可执行 CLI 入口且返回有效选测输出
  const verCliExec = spawnSync(process.execPath, [
    join(claudeOut, 'dist', 'verification-cli.mjs'),
    'test-plan', '--workspace', REPO_ROOT, '--paths', 'src/portable/engine.mjs', '--compact'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(verCliExec.status, 0, verCliExec.stderr || verCliExec.stdout);
  assert.match(verCliExec.stdout, /只读选测建议/);

  // 测试同回合先 Edit 1 文件后再通过 Bash 改动 3 文件 -> Stop 仍能检出 Shell 新脏文件并拦截
  const { dataDir: mixData, repoDir: mixRepo } = makeTempEnv(t);
  initGitRepo(mixRepo);
  mkdirSync(join(mixRepo, 'src'), { recursive: true });
  let mixNow = Date.now();
  const mixSid = 'sess-edit-then-shell';
  handlePortableHookEvent('claude', 'UserPromptSubmit', {
    session_id: mixSid,
    cwd: mixRepo,
    prompt: '修改模块并收尾'
  }, { dataDir: mixData, now: mixNow });
  const editFile = join(mixRepo, 'src', 'one.mjs');
  writeFileSync(editFile, 'export const one = 1;\n', 'utf8');
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: mixSid,
    cwd: mixRepo,
    tool_name: 'Edit',
    tool_input: { file_path: editFile, old_string: '0', new_string: '1' },
    tool_response: 'ok'
  }, { dataDir: mixData, now: (mixNow += 1000) });
  // 紧接着通过 Bash 改出另外 3 个实质源码文件（达到审查阈值 3 文件，且 node 脚本本身不得冒充实机验证）
  for (const name of ['s1.mjs', 's2.mjs', 's3.mjs']) {
    writeFileSync(join(mixRepo, 'src', name), `export const ${name.slice(0, 2)} = 1;\n`, 'utf8');
  }
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: mixSid,
    cwd: mixRepo,
    tool_name: 'Bash',
    tool_input: { command: 'node scripts/gen.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir: mixData, now: (mixNow += 1000) });
  const mixStop = runClaudeHookAdapter('Stop', {
    session_id: mixSid,
    cwd: mixRepo,
    stop_hook_active: false,
    last_assistant_message: '全部改完了。'
  }, { dataDir: mixData, now: (mixNow += 1000) });
  assert.equal(mixStop.exitCode, 0);
  const mixStopOut = JSON.parse(mixStop.stdout || '{}');
  assert.equal(mixStopOut.decision, 'block', '同回合 Edit 1 文件后再用 Bash 改 3 文件，Stop 必须检出并拦截审查与验证');
  assert.match(mixStopOut.reason, /日常代码审查门禁/);
  assert.match(mixStopOut.reason, /实机流程验证门禁/);

  // 测试窄边界：同轮先有较早的显式写命令 -> 已审查+已实机验证 -> 之后又用 node 脚本落盘 3 个新源码文件 -> Stop 仍按文件 mtime 识别新写入并拦截
  const { dataDir: seqData, repoDir: seqRepo } = makeTempEnv(t);
  initGitRepo(seqRepo);
  mkdirSync(join(seqRepo, 'src'), { recursive: true });
  const realBase = Date.now() - 5000;
  const seqSid = 'sess-mutating-then-node-gen';
  handlePortableHookEvent('claude', 'UserPromptSubmit', {
    session_id: seqSid,
    cwd: seqRepo,
    prompt: '调整脚本并收尾'
  }, { dataDir: seqData, now: realBase });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: seqSid,
    cwd: seqRepo,
    tool_name: 'Bash',
    tool_input: { command: 'echo note > README.md' },
    tool_response: 'Exit code: 0'
  }, { dataDir: seqData, now: realBase + 500 });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: seqSid,
    cwd: seqRepo,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'tiangong-reviewer', prompt: '盲审' },
    tool_response: '0 Critical / 0 Major / 0 Minor'
  }, { dataDir: seqData, now: realBase + 1500 });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: seqSid,
    cwd: seqRepo,
    tool_name: 'Bash',
    tool_input: { command: 'node dist/app.mjs --health' },
    tool_response: 'Exit code: 0'
  }, { dataDir: seqData, now: realBase + 2000 });
  // 此时落盘 3 个真实 mtime (~Date.now() > realBase + 500) 的新源码文件，模拟审查后 node 脚本写出代码
  for (const name of ['g1.mjs', 'g2.mjs', 'g3.mjs']) {
    writeFileSync(join(seqRepo, 'src', name), `export const ${name.slice(0, 2)} = 1;\n`, 'utf8');
  }
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: seqSid,
    cwd: seqRepo,
    tool_name: 'Bash',
    tool_input: { command: 'node scripts/gen.mjs' },
    tool_response: 'Exit code: 0'
  }, { dataDir: seqData, now: Date.now() + 200 });
  const seqStop = runClaudeHookAdapter('Stop', {
    session_id: seqSid,
    cwd: seqRepo,
    stop_hook_active: false,
    last_assistant_message: '全部改完了。'
  }, { dataDir: seqData, now: Date.now() + 500 });
  const seqStopOut = JSON.parse(seqStop.stdout || '{}');
  assert.equal(seqStopOut.decision, 'block', '审查验证后由 node 脚本落盘新源码文件，不得被更早的 lastMutatingShellAt 掩盖');
  assert.match(seqStopOut.reason, /日常代码审查门禁/);
  assert.match(seqStopOut.reason, /实机流程验证门禁/);

  // 定向提交 1 个小文件时，工作区里另外 3 个未暂存脏文件不得误触发提交前审查拦截
  const { dataDir: tgtData, repoDir: tgtRepo } = makeTempEnv(t);
  initGitRepo(tgtRepo);
  mkdirSync(join(tgtRepo, 'src'), { recursive: true });
  let tgtNow = Date.now();
  const tgtSid = 'sess-targeted-commit';
  writeFileSync(join(tgtRepo, 'src', 'small.mjs'), 'export const s = 1;\n', 'utf8');
  for (const name of ['dirty1.mjs', 'dirty2.mjs', 'dirty3.mjs']) {
    writeFileSync(join(tgtRepo, 'src', name), `export const d = "${name}";\n`, 'utf8');
  }
  execFileSync('git', ['-C', tgtRepo, 'add', 'src/small.mjs'], { stdio: 'ignore', windowsHide: true });
  const tgtCommit = runClaudeHookAdapter('PreToolUse', {
    session_id: tgtSid,
    cwd: tgtRepo,
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m "chore: small staged only"' }
  }, { dataDir: tgtData, now: (tgtNow += 1000) });
  assert.equal(tgtCommit.exitCode, 0, '定向小提交（仅暂存 1 文件）不得被未暂存的 3 个无关脏文件误拦');

  // 测试 install-codex.ps1：保留顶层自定义字段、混合 hook 组内用户命令、以及未闭合 START 标记后的用户内容
  const edgeCodexHome = join(base, 'codex-edge');
  mkdirSync(edgeCodexHome, { recursive: true });
  writeFileSync(
    join(edgeCodexHome, 'AGENTS.md'),
    '前置内容\n<!-- TIANGONG-GUARD:START -->\n用户误删了 END 标记后的重要笔记\n',
    'utf8'
  );
  writeFileSync(join(edgeCodexHome, 'hooks.json'), JSON.stringify({
    $schema: 'https://example.invalid/codex-hooks.schema.json',
    customFlag: true,
    hooks: {
      Stop: [
        {
          matcher: '*',
          hooks: [
            { type: 'command', command: 'echo keep-user-in-mixed-group' },
            { type: 'command', command: 'node "C:/old/codex-hook.mjs" Stop' }
          ]
        }
      ]
    }
  }, null, 2) + '\n', 'utf8');
  const rEdge = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', codexScript,
    '-CodexHome', edgeCodexHome, '-TiangongHome', fakeTgHome,
    '-SourceDir', codexOut, '-SkipBuild'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rEdge.status, 0, rEdge.stderr || rEdge.stdout);
  const edgeAgents = readFileSync(join(edgeCodexHome, 'AGENTS.md'), 'utf8');
  assert.ok(edgeAgents.includes('用户误删了 END 标记后的重要笔记'), '未闭合 START 标记后的用户内容必须保留');
  const edgeHooks = JSON.parse(readFileSync(join(edgeCodexHome, 'hooks.json'), 'utf8'));
  assert.equal(edgeHooks.$schema, 'https://example.invalid/codex-hooks.schema.json', '顶层非 hooks 字段必须保留');
  assert.equal(edgeHooks.customFlag, true);
  assert.equal(edgeHooks.hooks.Stop[0].hooks.length, 1, '混合组只应移除天工命令，保留用户自定义命令');
  assert.equal(edgeHooks.hooks.Stop[0].hooks[0].command, 'echo keep-user-in-mixed-group');

  // plugins: null 市场清单与空白市场清单安全写入
  writeFileSync(join(fakeMarket, '.claude-plugin', 'marketplace.json'), '   \n', 'utf8');
  const rEmptyMarket = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', claudeScript,
    '-Target', 'market', '-MarketRoot', fakeMarket, '-SourceDir', claudeOut, '-SkipBuild'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rEmptyMarket.status, 0, rEmptyMarket.stderr || rEmptyMarket.stdout);

  writeFileSync(join(fakeMarket, '.claude-plugin', 'marketplace.json'), '{"name":"test-market","plugins":null}\n', 'utf8');
  const rMarket = spawnSync(ps51, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', claudeScript,
    '-Target', 'market', '-MarketRoot', fakeMarket, '-SourceDir', claudeOut, '-SkipBuild'
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(rMarket.status, 0, rMarket.stderr || rMarket.stdout);
  const marketJson = JSON.parse(readFileSync(join(fakeMarket, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.equal(marketJson.plugins.length, 1);
  assert.equal(marketJson.plugins[0].name, 'tiangong-guard');
});

test('跨宿主便携内核：接通 t3 实机入口、嵌套 verify/SKILL.md 与仓库原则文档挂接', (t) => {
  const { dataDir, repoDir } = makeTempEnv(t, 'tg-portable-t3-');
  initGitRepo(repoDir);
  mkdirSync(join(repoDir, 'docs'), { recursive: true });
  mkdirSync(join(repoDir, 'apps', 'cli', 'src'), { recursive: true });
  mkdirSync(join(repoDir, 'apps', 'cli', '.claude', 'skills', 'verify'), { recursive: true });
  writeFileSync(join(repoDir, 'docs', 'PRODUCT.md'), '# 产品原则\n', 'utf8');
  writeFileSync(join(repoDir, 'docs', 'SECURITY.md'), '# 威胁模型\n', 'utf8');
  writeFileSync(join(repoDir, 'docs', 'test-tiers.json'), JSON.stringify({
    version: 1,
    tiers: {
      t3: {
        entryPoints: ['dotnet test --filter Category=Live'],
        note: '使用本地隔离容器验证'
      }
    }
  }), 'utf8');
  writeFileSync(join(repoDir, 'apps', 'cli', '.claude', 'skills', 'verify', 'SKILL.md'), '# verify\n', 'utf8');

  let now = Date.now();
  const sid = 'sess-portable-t3';
  const targetFile = join(repoDir, 'apps', 'cli', 'src', 'worker.ts');

  handlePortableHookEvent('claude', 'UserPromptSubmit', {
    session_id: sid,
    cwd: repoDir,
    prompt: '重构 cli 工作器'
  }, { dataDir, now: (now += 1000) });

  // 写入 3 个实质文件（触发审查 + 实机验证）
  for (const rel of ['apps/cli/src/worker.ts', 'apps/cli/src/parser.ts', 'apps/cli/src/runner.ts']) {
    const abs = join(repoDir, rel);
    writeFileSync(abs, Array.from({ length: 25 }, (_, i) => `export const x${i} = ${i};`).join('\n'), 'utf8');
    handlePortableHookEvent('claude', 'PostToolUse', {
      session_id: sid,
      cwd: repoDir,
      tool_name: 'Write',
      tool_input: { file_path: abs, content: Array.from({ length: 25 }, (_, i) => `export const x${i} = ${i};`).join('\n') },
      tool_response: 'ok'
    }, { dataDir, now: (now += 1000) });
  }

  // Stop 拦截应同时透出原则文档、嵌套 verify/SKILL.md 与 t3 真实入口
  const stopBlockedRaw = runClaudeHookAdapter('Stop', {
    session_id: sid,
    cwd: repoDir,
    stop_hook_active: false,
    last_assistant_message: '已完成改造。'
  }, { dataDir, now: (now += 1000) });
  const stopBlocked = JSON.parse(stopBlockedRaw.stdout);
  assert.equal(stopBlocked.decision, 'block');
  assert.match(stopBlocked.reason, /docs\/PRODUCT\.md/);
  assert.match(stopBlocked.reason, /docs\/SECURITY\.md/);
  assert.match(stopBlocked.reason, /apps\/cli\/\.claude\/skills\/verify\/SKILL\.md/);
  assert.match(stopBlocked.reason, /dotnet test --filter Category=Live/);

  // 通过 Bash 执行 t3 真实入口命令应记录为 live，再完成只读审查后 Stop 放行
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'dotnet test --filter Category=Live' },
    tool_response: 'Passed! - Failed: 0, Passed: 3'
  }, { dataDir, now: (now += 1000) });
  const ledgerAfterT3 = readSessionLedger('claude', sid, { dataDir });
  assert.ok(ledgerAfterT3.lastLiveVerifyAt >= ledgerAfterT3.lastSubstantiveWriteAt, 't3 命令应记录为实机验证通过');

  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid,
    cwd: repoDir,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'tiangong-reviewer', description: 'blind code review' },
    tool_response: '无阻断缺陷 / 通过'
  }, { dataDir, now: (now += 1000) });

  // 验证 detectVerificationSignal 直接接通 t3EntryPoints，且支持项目自举 t3 显式声明静态 CLI 入口同时守住外部项目降级防线
  const sig = detectVerificationSignal('Bash', { command: 'dotnet test --filter Category=Live' }, 'ok', {
    t3EntryPoints: ['dotnet test --filter Category=Live']
  });
  assert.equal(sig?.kind, 'live');
  const selfBootstrapCmd = 'node dist/hygiene-audit-cli.mjs --git-diff --workspace . --text';
  assert.equal(
    detectVerificationSignal('Bash', { command: selfBootstrapCmd }, 'ok', { t3EntryPoints: [selfBootstrapCmd] })?.kind,
    'live',
    '项目在 t3.entryPoints 显式声明自举 CLI 入口时便携宿主应与 AG 保持一致判为 live'
  );
  assert.equal(
    detectVerificationSignal('Bash', { command: selfBootstrapCmd }, 'ok', { t3EntryPoints: ['dotnet test --filter Category=Live'] })?.kind,
    'build_or_unit',
    '未在 t3.entryPoints 声明静态审计 CLI 时仍须归类为 build_or_unit'
  );

  // 新一轮仅改 1 文件并执行 t3 入口 -> Stop 直接放行
  const sid2 = 'sess-portable-t3-pass';
  handlePortableHookEvent('claude', 'UserPromptSubmit', {
    session_id: sid2,
    cwd: repoDir,
    prompt: '微调 worker'
  }, { dataDir, now: (now += 1000) });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid2,
    cwd: repoDir,
    tool_name: 'Edit',
    tool_input: { file_path: targetFile, old_string: 'x0 = 0', new_string: 'x0 = 1' },
    tool_response: 'ok'
  }, { dataDir, now: (now += 1000) });
  handlePortableHookEvent('claude', 'PostToolUse', {
    session_id: sid2,
    cwd: repoDir,
    tool_name: 'Bash',
    tool_input: { command: 'dotnet test --filter Category=Live' },
    tool_response: 'ok'
  }, { dataDir, now: (now += 1000) });
  const stopPassed = runClaudeHookAdapter('Stop', {
    session_id: sid2,
    cwd: repoDir,
    stop_hook_active: false,
    last_assistant_message: '已微调并通过实机验证。'
  }, { dataDir, now: (now += 1000) });
  assert.equal(stopPassed.exitCode, 0);
  assert.equal(stopPassed.stdout.trim(), '');
});
