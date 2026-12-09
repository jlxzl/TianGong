import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  analyzeCurrentTurnDailyReview,
  isGitCommitCommand
} from '../src/modules/quota-guard/daily-review-guard.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { readEvents } from '../src/core/events.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { initBlueprint } from '../src/core/blueprint.mjs';

function createDailyReviewEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-daily-rev-'));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'docs'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'docs', 'review-checklist.md'), '# 项目审查清单\n- 检查竞态与跨脚本冲突\n', 'utf8');

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');

  function addConv(id, { agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
    sumDb
      .prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentName, parentId, killed, status, '2026-12-09 12:00:00');
  }

  function writeTranscript(convId, entries) {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  }

  function setQuota({ fiveHourPct = 80, weeklyPct = 80, now = Date.now() } = {}) {
    writeFileSync(quotaSamplesPath, JSON.stringify([
      {
        id: 'test::gemini-5h',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 3_600_000,
        checkpoints: [{ atMs: now - 30_000, fraction: fiveHourPct / 100 }]
      },
      {
        id: 'test::gemini-weekly',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 86_400_000,
        checkpoints: [{ atMs: now - 30_000, fraction: weeklyPct / 100 }]
      }
    ]), 'utf8');
  }

  function cleanup() {
    try { sumDb.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }

  return { root, workspaceRoot, dataDir, appDataDir, quotaSamplesPath, addConv, writeTranscript, setQuota, cleanup };
}

function makeEditEntry(stepIndex, filePath, lineCount = 5) {
  const replacement = Array.from({ length: lineCount }, (_, i) => `const v${i} = ${i};`).join('\n');
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [
      {
        name: 'edit_file',
        args: {
          Path: filePath,
          Target: 'const oldVal = 0;',
          Replacement: replacement
        }
      }
    ]
  };
}

function makeSubagentEntry(stepIndex, { typeName = 'research', role = 'Coupling & Boundary Reviewer', prompt = '请对着 git diff 与项目自检清单做正交对抗盲审，检查竞态、跨脚本冲突与空值边界' } = {}) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [
      {
        name: 'invoke_subagent',
        args: {
          TypeName: typeName,
          Role: role,
          Prompt: prompt,
          Model: 'flash'
        }
      }
    ]
  };
}

test('isGitCommitCommand: 精准识别各类 git commit 并零误判常规命令与参数', () => {
  assert.equal(isGitCommitCommand('git commit -m "feat: add review guard"'), true);
  assert.equal(isGitCommitCommand('git -C d:/repo commit --amend --no-edit'), true);
  assert.equal(isGitCommitCommand('git -c user.name=bot commit -m "fix"'), true);
  assert.equal(isGitCommitCommand('git add -A && git commit -m "ship"'), true);
  assert.equal(isGitCommitCommand('npm run build; git commit -m "ok"'), true);
  assert.equal(isGitCommitCommand('pwsh -Command "git commit -m fix"'), true);
  assert.equal(isGitCommitCommand('cmd /c "git commit -m fix"'), true);
  assert.equal(isGitCommitCommand('bash -c "git commit -m fix"'), true);
  assert.equal(isGitCommitCommand('git commit -m "--dry-run"'), true);

  assert.equal(isGitCommitCommand('npm test'), false);
  assert.equal(isGitCommitCommand('git status --short'), false);
  assert.equal(isGitCommitCommand('git diff HEAD~1'), false);
  assert.equal(isGitCommitCommand('git log --grep="commit" -n 5'), false);
  assert.equal(isGitCommitCommand('git commit --dry-run -m "preview"'), false);
  assert.equal(isGitCommitCommand('git commit --help'), false);
  assert.equal(isGitCommitCommand('echo "git commit -m fake"'), false);
  assert.equal(isGitCommitCommand('Write-Output @" \ngit commit -m fake\n"@'), false);
});

test('analyzeCurrentTurnDailyReview: 双阈值、防探索子代理凑数、审后小修免循环与新增文件再审', () => {
  // 1) 小改动（2 个实质文件共 12 行）低于阈值 -> 不触发
  const small = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 6),
    makeEditEntry(3, '/repo/src/b.mjs', 6),
    makeEditEntry(4, '/repo/README.md', 80),
    makeEditEntry(5, '/repo/test/a.test.mjs', 120)
  ]);
  assert.equal(small.meetsThreshold, false);
  assert.equal(small.needsReview, false);

  // 2) 达到文件数阈值（3 个实质文件哪怕各 4 行） -> 触发
  const byFiles = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 4),
    makeEditEntry(3, '/repo/src/b.mjs', 4),
    makeEditEntry(4, '/repo/src/c.mjs', 4)
  ]);
  assert.equal(byFiles.meetsThreshold, true);
  assert.equal(byFiles.needsReview, true);
  assert.equal(byFiles.substantiveFileCount, 3);

  // 3) 单文件大改达到行数阈值（65 行） -> 触发
  const byLines = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/big.mjs', 65)
  ]);
  assert.equal(byLines.meetsThreshold, true);
  assert.equal(byLines.needsReview, true);

  // 4) 写入前派过审查子代理 + 写入后仅派探索/查文档/browser 子代理 -> 均不算有效审查，仍拦截
  const spoofed = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeSubagentEntry(2, { role: 'Pre-edit Reviewer', prompt: '先审一下既有代码看看结构有没有旧问题' }),
    makeEditEntry(3, '/repo/src/a.mjs', 25),
    makeEditEntry(4, '/repo/src/b.mjs', 25),
    makeEditEntry(5, '/repo/src/c.mjs', 25),
    makeSubagentEntry(6, { typeName: 'research', role: 'Codebase Researcher', prompt: 'Search where foo is defined and summarize the docs' }),
    makeSubagentEntry(7, { typeName: 'browser', role: 'UI Verifier', prompt: '打开浏览器审查一下页面渲染结果和控制台' })
  ]);
  assert.equal(spoofed.needsReview, true);
  assert.equal(spoofed.reasonCode, 'no_review_after_write');

  // 5) 写入后派有效独立审查子代理 -> 放行
  const reviewed = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 25),
    makeEditEntry(3, '/repo/src/b.mjs', 25),
    makeEditEntry(4, '/repo/src/c.mjs', 25),
    makeSubagentEntry(5)
  ]);
  assert.equal(reviewed.needsReview, false);
  assert.equal(reviewed.reasonCode, 'reviewed');

  // 6) 审查后仅对已审文件做定向小修（10 行 < 60，未触及新实质文件） -> 免死循环直接放行
  const targetedFix = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 25),
    makeEditEntry(3, '/repo/src/b.mjs', 25),
    makeEditEntry(4, '/repo/src/c.mjs', 25),
    makeSubagentEntry(5),
    makeEditEntry(6, '/repo/src/b.mjs', 10)
  ]);
  assert.equal(targetedFix.needsReview, false);
  assert.equal(targetedFix.reasonCode, 'targeted_fix_after_review');

  // 7) 审查后又改动未审新实质文件 -> 重新拦截要求补审
  const newFileAfterReview = analyzeCurrentTurnDailyReview([
    { type: 'USER_INPUT', step_index: 1 },
    makeEditEntry(2, '/repo/src/a.mjs', 25),
    makeEditEntry(3, '/repo/src/b.mjs', 25),
    makeEditEntry(4, '/repo/src/c.mjs', 25),
    makeSubagentEntry(5),
    makeEditEntry(6, '/repo/src/d.mjs', 8)
  ]);
  assert.equal(newFileAfterReview.needsReview, true);
  assert.equal(newFileAfterReview.reasonCode, 'modified_after_review');
  assert.deepEqual(newFileAfterReview.postReviewNewFiles, ['src/d.mjs']);
});

test('日常双出口确定性守卫全链路：PreToolUse(git commit) 拦截 + Stop 兜底 + 2 次上限防锁死 + 全豁免边界与通道 C 覆写', () => {
  const env = createDailyReviewEnv();
  const now = 1_766_000_000_000;
  try {
    const convId = 'c-daily-main';
    env.addConv(convId);
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    // 写入 3 个实质文件（无独立审查；路径用真实项目目录，避开 isSubstantiveCodePath 对系统 temp 目录的排除）
    env.writeTranscript(convId, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo-project/src/one.mjs', 12),
      makeEditEntry(3, '/demo-project/src/two.mjs', 12),
      makeEditEntry(4, '/demo-project/src/three.mjs', 12)
    ]);

    // 1) 非 commit 的 run_command 快速放行
    const nonCommit = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '帮我改完这三个模块',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }
    }, { ...env, now });
    assert.deepEqual(nonCommit, { decision: 'allow' });

    // 2) git commit 被出口 A 拦截（第 1 次），文案必须自带 skills/review/SKILL.md 与 docs/review-checklist.md 路径防压缩失忆
    const commit1 = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '帮我改完这三个模块并提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: update"' } }
    }, { ...env, now: now + 10 });
    assert.equal(commit1.decision, 'deny');
    assert.match(commit1.reason, /提交前拦截/);
    assert.match(commit1.reason, /skills\/review\/SKILL\.md/);
    assert.match(commit1.reason, /docs\/review-checklist\.md/);
    assert.match(commit1.reason, /src\/one\.mjs/);

    // 3) 同一批改动若不审直接 Stop -> 出口 B 触发第 2 次强警告拦截
    const stop2 = dispatchHookEvent('Stop', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '帮我改完这三个模块'
    }, { ...env, now: now + 20 });
    assert.equal(stop2.decision, 'continue');
    assert.match(stop2.reason, /收尾兜底/);
    assert.match(stop2.reason, /第 2\/2 次警告/);

    // 4) 达到 maxInterceptsPerBatch=2 后第 3 次 Fail-Open 放行，绝不锁死用户
    const commit3 = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '帮我改完这三个模块',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "force"' } }
    }, { ...env, now: now + 30 });
    assert.deepEqual(commit3, { decision: 'allow' });

    // 5) 审计事件记录齐全
    const rules = readEvents({ dataDir: env.dataDir, limit: 20 }).map((e) => e.rule);
    assert.ok(rules.includes('daily_review_before_commit'));
    assert.ok(rules.includes('stop_require_daily_review'));

    // 6) 新会话测全豁免：#skip-review、/swarm、活跃蓝图、低配额保护区、定时自动化
    const convExempt = 'c-daily-exempt';
    env.addConv(convExempt);
    env.writeTranscript(convExempt, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo-project/src/x.mjs', 70)
    ]);

    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '快速提交 #skip-review',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "skip"' } }
    }, { ...env, now: now + 40 }), { decision: 'allow' });

    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '/swarm 并行改造',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "swarm"' } }
    }, { ...env, now: now + 50 }), { decision: 'allow' });

    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      isAutomation: true,
      lastUserInput: '定时汇总提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "auto"' } }
    }, { ...env, now: now + 60 }), { decision: 'allow' });

    // 低配额保护区自动豁免（防与低配额禁新派子代理死锁）
    env.setQuota({ fiveHourPct: 2, weeklyPct: 50, now: now + 70 });
    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convExempt,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '收尾提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "lowquota"' } }
    }, { ...env, now: now + 70 }), { decision: 'allow' });
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now: now + 80 });

    // 绑定活跃 Swarm 蓝图自动让位
    const convSwarmBp = 'c-daily-bp';
    env.addConv(convSwarmBp);
    env.writeTranscript(convSwarmBp, [
      { type: 'USER_INPUT', step_index: 1 },
      makeEditEntry(2, '/demo-project/src/z.mjs', 70)
    ]);
    initBlueprint({
      kind: 'research',
      projectTitle: '调研',
      goal: '只读调研',
      phases: [{ id: 'P1', title: '调研' }]
    }, { workspaceRoot: env.workspaceRoot, conversationId: convSwarmBp, dataDir: env.dataDir, now: now + 85 });
    assert.deepEqual(dispatchHookEvent('PreToolUse', {
      conversationId: convSwarmBp,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '提交笔记',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "notes"' } }
    }, { ...env, now: now + 90 }), { decision: 'allow' });

    // 7) PreInvocation 通道 C：默认态静默；关闭时注覆写，恢复时补恢复声明
    const convCh = 'c-daily-channel-c';
    env.addConv(convCh);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 1,
      lastUserInput: '普通对话'
    }, { ...env, now: now + 100 }), {});

    saveSettings({ modules: { quotaGuard: { dailyReview: { enabled: false } } } }, { dataDir: env.dataDir });
    const offInj = dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 2,
      lastUserInput: '继续'
    }, { ...env, now: now + 110 });
    assert.equal(offInj.injectSteps?.length, 1);
    assert.match(offInj.injectSteps[0].systemMessage.systemMessage, /日常代码审查护卫: 关闭/);

    // 重复调用去重不刷屏
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 3,
      lastUserInput: '继续'
    }, { ...env, now: now + 120 }), {});

    // 恢复默认开启态补发 1 行恢复声明
    saveSettings({ modules: { quotaGuard: { dailyReview: { enabled: true } } } }, { dataDir: env.dataDir });
    const onInj = dispatchHookEvent('PreInvocation', {
      conversationId: convCh,
      invocationNum: 4,
      lastUserInput: '继续'
    }, { ...env, now: now + 130 });
    assert.equal(onInj.injectSteps?.length, 1);
    assert.match(onInj.injectSteps[0].systemMessage.systemMessage, /日常代码审查护卫: 已恢复开启/);
  } finally {
    env.cleanup();
  }
});
