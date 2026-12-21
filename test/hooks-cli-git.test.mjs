/**
 * 天工（TianGong）Hook 子进程启动器与真实 Git 提交门禁集成测试
 * - 从 test/hooks.test.mjs 拆出含 spawnSync / git init / createBlueprintProof 的重型用例，避免拖慢 test:quick
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { isGitCommitCommand } from '../src/modules/quota-guard/daily-review-guard.mjs';
import { readEvents } from '../src/core/events.mjs';
import { initBlueprint } from '../src/core/blueprint.mjs';
import { createFixtureEnv } from './helpers/hooks-fixture.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

test('CLI dispatch & hooks.json 启动器 Fail-Open：无关 CWD 正确解析且坏 stdin 永不非零退出', () => {
  const resPreInv = spawnSync(process.execPath, ['dist/hook-dispatch.mjs', 'PreInvocation'], {
    input: '{invalid-json-payload',
    encoding: 'utf8'
  });
  assert.equal(resPreInv.status, 0);
  assert.equal(resPreInv.stdout.trim(), '{}');

  // PreToolUse 坏 stdin 必须显式返回 {"decision":"allow"}，不能输出 {}
  const resPreTool = spawnSync(process.execPath, ['dist/hook-dispatch.mjs', 'PreToolUse'], {
    input: '{invalid-json-payload',
    encoding: 'utf8'
  });
  assert.equal(resPreTool.status, 0);
  assert.deepEqual(JSON.parse(resPreTool.stdout.trim()), { decision: 'allow' });

  // 从与插件完全无关的临时目录执行 hooks.json 里的真实 PreToolUse 命令（带 PLUGIN_ROOT）
  const hooksJson = JSON.parse(readFileSync('hooks.json', 'utf8'));
  const preToolCmd = hooksJson.tiangong.PreToolUse[0].hooks[0].command;
  const foreignCwd = mkdtempSync(join(tmpdir(), 'tg-foreign-cwd-'));
  try {
    const repoRoot = resolve('.');
    // 送达钩子单独选择编译方式，两种失败情况都要用分发的完整命令验证。
    for (const pluginRoot of [repoRoot, join(foreignCwd, 'missing')]) {
      const preInvocation = spawnSync(hooksJson.tiangong.PreInvocation[0].command, {
        cwd: foreignCwd,
        shell: true,
        env: {
          ...process.env,
          AGY_PLUGIN_ROOT: '',
          GEMINI_HOME: '',
          USERPROFILE: foreignCwd,
          HOME: foreignCwd,
          PLUGIN_ROOT: pluginRoot,
          PLUGIN_DATA: foreignCwd
        },
        input: '{invalid-json-payload',
        encoding: 'utf8'
      });
      assert.equal(preInvocation.status, 0);
      assert.deepEqual(JSON.parse(preInvocation.stdout), {});
    }
    const fromForeign = spawnSync(preToolCmd, {
      cwd: foreignCwd,
      shell: true,
      env: { ...process.env, PLUGIN_ROOT: repoRoot, PLUGIN_DATA: foreignCwd },
      input: JSON.stringify({
        conversationId: 'c-foreign',
        toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', model: 'claude-opus-5-5-high' } }
      }),
      encoding: 'utf8'
    });
    assert.equal(fromForeign.status, 0);
    assert.equal(JSON.parse(fromForeign.stdout.trim()).decision, 'deny');

    // 当所有候选目录都不含插件时，PreToolUse 启动器必须 Fail-Open 输出 {"decision":"allow"}
    const noPlugin = spawnSync(preToolCmd, {
      cwd: foreignCwd,
      shell: true,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        USERPROFILE: foreignCwd,
        HOME: foreignCwd,
        PLUGIN_ROOT: join(foreignCwd, 'missing'),
        PLUGIN_DATA: foreignCwd
      },
      input: '{}',
      encoding: 'utf8'
    });
    assert.equal(noPlugin.status, 0);
    assert.deepEqual(JSON.parse(noPlugin.stdout.trim()), { decision: 'allow' });

    // 验证 hooks.json PreToolUse 匹配器精确锚定覆盖 swarm、invoke_subagent、run_workflow、run_command 与编辑工具（行为条件提醒）
    const matcherRe = new RegExp(hooksJson.tiangong.PreToolUse[0].matcher);
    assert.equal(matcherRe.test('swarm'), true);
    assert.equal(matcherRe.test('invoke_subagent'), true);
    assert.equal(matcherRe.test('run_workflow'), true);
    assert.equal(matcherRe.test('run_command'), true);
    assert.equal(matcherRe.test('edit_file'), true);
    assert.equal(matcherRe.test('write_file'), true);
    assert.equal(matcherRe.test('read_file'), false, '读取类工具不挂钩子（调用量最大，且不涉及先回答再动手）');
    assert.equal(matcherRe.test('my_swarm_status'), false);
    assert.equal(matcherRe.test('run_workflow_helper'), false);
    assert.equal(matcherRe.test('run_command_extra'), false);
    assert.equal(matcherRe.test('edit_file_batch'), false);
  } finally {
    rmSync(foreignCwd, { recursive: true, force: true });
  }
});

test('PreToolUse(run_command): 仓库卫生提交前门禁优先拦截、普通命令零误拦、#skip-hygiene 放行并衔接日常审查门禁', () => {
  const env = createFixtureEnv();
  const now = 1_797_500_000_000;
  const writeConvTranscript = (convId, entries) => {
    const dir = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  };
  const makeSubstantiveEdit = (stepIndex, filePath, lineCount = 10) => ({
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{
      name: 'edit_file',
      args: {
        Path: filePath,
        Target: 'const oldVal = 0;',
        Replacement: Array.from({ length: lineCount }, (_, idx) => `const v${idx} = ${idx};`).join('\n')
      }
    }]
  });

  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    const wsRepo = join(env.root, 'ws-hygiene-repo');
    const wsClean = join(env.root, 'ws-clean-other');
    mkdirSync(join(wsRepo, 'src'), { recursive: true });
    mkdirSync(join(wsRepo, 'config'), { recursive: true });
    mkdirSync(wsClean, { recursive: true });

    execFileSync('git', ['-C', wsRepo, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', wsRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', wsRepo, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
    writeFileSync(join(wsRepo, '.gitkeep'), '', 'utf8');
    execFileSync('git', ['-C', wsRepo, 'add', '.gitkeep'], { stdio: 'ignore' });
    execFileSync('git', ['-C', wsRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    // 写入 3 个实质模块 + 1 个带 UTF-8 BOM 的 JSON 硬伤并暂存
    writeFileSync(join(wsRepo, 'src', 'mod-a.mjs'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(wsRepo, 'src', 'mod-b.mjs'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(wsRepo, 'src', 'mod-c.mjs'), 'export const c = 3;\n', 'utf8');
    const bomJson = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"ok":false}\n', 'utf8')]);
    writeFileSync(join(wsRepo, 'config', 'bad.json'), bomJson);
    execFileSync('git', ['-C', wsRepo, 'add', 'src/mod-a.mjs', 'src/mod-b.mjs', 'src/mod-c.mjs', 'config/bad.json'], { stdio: 'ignore' });

    // 1) 非 commit 的普通命令即使仓库存在硬伤也绝不误拦
    const convMain = 'c-hook-hygiene-1';
    env.addChild(convMain, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convMain, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/mod-a.mjs', 10),
      makeSubstantiveEdit(3, 'src/mod-b.mjs', 10),
      makeSubstantiveEdit(4, 'src/mod-c.mjs', 10)
    ]);

    for (const cmd of ['git status --short', 'npm test', 'echo "git commit -m fake"']) {
      const passNormal = dispatchHookEvent('PreToolUse', {
        conversationId: convMain,
        workspacePaths: [wsRepo],
        lastUserInput: '检查仓库状态',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } }
      }, { ...env, now });
      assert.deepEqual(passNormal, { decision: 'allow' }, `普通命令不应被提交前门禁误拦: ${cmd}`);
    }

    // 2) git commit 命中硬伤时优先被 repo-hygiene-guard 拦截（不先走 daily-review-guard）
    const hygieneDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convMain,
      workspacePaths: [wsRepo],
      lastUserInput: '提交全部改动',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: add modules"' } }
    }, { ...env, now: now + 10 });
    assert.equal(hygieneDeny.decision, 'deny');
    assert.match(hygieneDeny.reason, /天工仓库卫生门禁·提交前拦截/);
    assert.match(hygieneDeny.reason, /config\/bad\.json:1/);
    assert.match(hygieneDeny.reason, /json_utf8_bom/);
    assert.match(hygieneDeny.reason, /#skip-hygiene/);

    const eventsAfterFirst = readEvents({ dataDir: env.dataDir, limit: 20 });
    assert.ok(eventsAfterFirst.some((e) => e.rule === 'repo_hygiene_before_commit' && e.action === 'deny'));
    assert.equal(eventsAfterFirst.some((e) => e.rule === 'daily_review_before_commit'), false);

    // 3) 即使主工作区传另一个干净目录，git -C <wsRepo> commit 仍精准扫描目标仓库并拦截
    const convDashC = 'c-hook-hygiene-dash-c';
    env.addChild(convDashC, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convDashC, [{ type: 'USER_INPUT', step_index: 1 }]);
    const dashCDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convDashC,
      workspacePaths: [wsClean],
      lastUserInput: '跨目录提交',
      toolCall: { name: 'run_command', args: { CommandLine: `git -C "${wsRepo}" commit -m "feat: target repo"` } }
    }, { ...env, now: now + 20 });
    assert.equal(dashCDeny.decision, 'deny');
    assert.match(dashCDeny.reason, /天工仓库卫生门禁·提交前拦截/);
    assert.match(dashCDeny.reason, /config\/bad\.json:1/);

    // 4) 带 #skip-hygiene 跳过仓库卫生后，继续走日常代码审查门禁（因 3 个实质文件未盲审而被拦）
    const convSkipHygiene = 'c-hook-hygiene-skip';
    env.addChild(convSkipHygiene, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convSkipHygiene, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/mod-a.mjs', 10),
      makeSubstantiveEdit(3, 'src/mod-b.mjs', 10),
      makeSubstantiveEdit(4, 'src/mod-c.mjs', 10)
    ]);

    const fallthroughDailyDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convSkipHygiene,
      workspacePaths: [wsRepo],
      lastUserInput: '确认误报直接提交 #skip-hygiene',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: skip hygiene"' } }
    }, { ...env, now: now + 30 });
    assert.equal(fallthroughDailyDeny.decision, 'deny');
    assert.match(fallthroughDailyDeny.reason, /天工日常代码审查门禁·提交前拦截/);
    assert.match(fallthroughDailyDeny.reason, /skills\/review\/SKILL\.md/);

    // 5) 同时携带 #skip-hygiene 与 #skip-review 时双门禁均放行
    const bothSkipped = dispatchHookEvent('PreToolUse', {
      conversationId: convSkipHygiene,
      workspacePaths: [wsRepo],
      lastUserInput: '跳过双门禁直接提交 #skip-hygiene #skip-review',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: ship"' } }
    }, { ...env, now: now + 40 });
    assert.deepEqual(bothSkipped, { decision: 'allow' });

    // 6) 未达日常审查阈值的小改动会话带 #skip-hygiene 应直接放行
    const convSmall = 'c-hook-hygiene-small';
    env.addChild(convSmall, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convSmall, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/mod-a.mjs', 3)
    ]);
    const smallSkipHygiene = dispatchHookEvent('PreToolUse', {
      conversationId: convSmall,
      workspacePaths: [wsRepo],
      lastUserInput: '小修提交 #skip-hygiene',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "fix: small"' } }
    }, { ...env, now: now + 50 });
    assert.deepEqual(smallSkipHygiene, { decision: 'allow' });
  } finally {
    env.cleanup();
  }
});

test('PreToolUse(run_command): Major-3 回归 — -am "--dry-run"/-am "-h" 防绕过、-ah 零误拦与单行多仓不漏检第二仓', () => {
  const env = createFixtureEnv();
  const now = 1_797_600_000_000;
  const writeConvTranscript = (convId, entries) => {
    const dir = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return filePath;
  };
  const makeSubstantiveEdit = (stepIndex, filePath, lineCount = 10) => ({
    type: 'PLANNER_RESPONSE',
    step_index: stepIndex,
    tool_calls: [{
      name: 'edit_file',
      args: {
        Path: filePath,
        Target: 'const oldVal = 0;',
        Replacement: Array.from({ length: lineCount }, (_, idx) => `const v${idx} = ${idx};`).join('\n')
      }
    }]
  });
  const initRepo = (dir) => {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
    writeFileSync(join(dir, '.gitkeep'), '', 'utf8');
    execFileSync('git', ['-C', dir, 'add', '.gitkeep'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  };

  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 85, now });

    const cleanRepo = join(env.root, 'clean-repo');
    const dirtyRepo = join(env.root, 'dirty-repo');
    const dirtyMultiRepo = join(env.root, 'dirty-multi-repo');
    initRepo(cleanRepo);
    initRepo(dirtyRepo);
    initRepo(dirtyMultiRepo);

    const realGh = ['ghp', 'Major3HookSecretToken123456'].join('_');
    // dirtyRepo: 已暂存干净 staged.txt，未暂存 tracked 文件 unstaged-leak.txt 含真实凭据
    writeFileSync(join(dirtyRepo, 'staged.txt'), 'v1\n', 'utf8');
    writeFileSync(join(dirtyRepo, 'unstaged-leak.txt'), 'clean\n', 'utf8');
    execFileSync('git', ['-C', dirtyRepo, 'add', 'staged.txt', 'unstaged-leak.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dirtyRepo, 'commit', '-m', 'base'], { stdio: 'ignore' });

    writeFileSync(join(dirtyRepo, 'staged.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['-C', dirtyRepo, 'add', 'staged.txt'], { stdio: 'ignore' });
    writeFileSync(join(dirtyRepo, 'unstaged-leak.txt'), `token=${realGh}\n`, 'utf8');

    // dirtyMultiRepo: 已暂存含密文件 multi-leak.txt
    writeFileSync(join(dirtyMultiRepo, 'multi-leak.txt'), `secret=${realGh}\n`, 'utf8');
    execFileSync('git', ['-C', dirtyMultiRepo, 'add', 'multi-leak.txt'], { stdio: 'ignore' });

    // 1) git commit -am "--dry-run" 与 git commit -am "-h" 均必须识别并被拦截记录 repo_hygiene_before_commit
    assert.equal(isGitCommitCommand('git commit -am "--dry-run"'), true);
    assert.equal(isGitCommitCommand('git commit -am "-h"'), true);

    const convDryMsg = 'c-major3-am-dryrun';
    env.addChild(convDryMsg, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convDryMsg, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyDryMsg = dispatchHookEvent('PreToolUse', {
      conversationId: convDryMsg,
      workspacePaths: [dirtyRepo],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -am "--dry-run"' } }
    }, { ...env, now: now + 10 });
    assert.equal(denyDryMsg.decision, 'deny');
    assert.match(denyDryMsg.reason, /unstaged-leak\.txt:1/);
    assert.ok(readEvents({ dataDir: env.dataDir, rule: 'repo_hygiene_before_commit' }).some((e) => e.conversationId === convDryMsg && e.action === 'deny'));

    const convHelpMsg = 'c-major3-am-help';
    env.addChild(convHelpMsg, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convHelpMsg, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyHelpMsg = dispatchHookEvent('PreToolUse', {
      conversationId: convHelpMsg,
      workspacePaths: [dirtyRepo],
      lastUserInput: '提交',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -am "-h"' } }
    }, { ...env, now: now + 20 });
    assert.equal(denyHelpMsg.decision, 'deny');
    assert.match(denyHelpMsg.reason, /unstaged-leak\.txt:1/);
    assert.ok(readEvents({ dataDir: env.dataDir, rule: 'repo_hygiene_before_commit' }).some((e) => e.conversationId === convHelpMsg && e.action === 'deny'));

    // 2) 非执行短参/长参（含 git commit -ah、-m"fix" --dry-run、-am"fix" --dry-run）即使在未审查中大型改动会话中也必须放行
    assert.equal(isGitCommitCommand('git commit -ah'), false);
    const convNonExec = 'c-major3-nonexec';
    env.addChild(convNonExec, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convNonExec, [
      { type: 'USER_INPUT', step_index: 1 },
      makeSubstantiveEdit(2, 'src/a.mjs', 25),
      makeSubstantiveEdit(3, 'src/b.mjs', 25),
      makeSubstantiveEdit(4, 'src/c.mjs', 25)
    ]);
    for (const cmd of [
      'git commit -ah',
      'git commit --dry-run',
      'git commit -m"fix" --dry-run',
      'git commit -am"fix" --dry-run',
      'git commit --help',
      'git commit --short',
      'git commit --porcelain'
    ]) {
      const allowRes = dispatchHookEvent('PreToolUse', {
        conversationId: convNonExec,
        workspacePaths: [dirtyRepo],
        lastUserInput: '查看提交帮助或演练',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } }
      }, { ...env, now: now + 30 });
      assert.deepEqual(allowRes, { decision: 'allow' }, `非执行命令不应触发拦截: ${cmd}`);
    }

    // 3) 单行多仓：首仓 cleanRepo 干净，第二仓 dirtyMultiRepo / dirtyRepo 含硬伤 -> 必须拦截并命中第二仓硬伤文件
    const convMulti = 'c-major3-multi';
    env.addChild(convMulti, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convMulti, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyMulti = dispatchHookEvent('PreToolUse', {
      conversationId: convMulti,
      workspacePaths: [cleanRepo],
      lastUserInput: '连续提交两个仓库',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `git -C "${cleanRepo}" commit --allow-empty -m ok && git -C "${dirtyMultiRepo}" commit -m leak` }
      }
    }, { ...env, now: now + 40 });
    assert.equal(denyMulti.decision, 'deny');
    assert.match(denyMulti.reason, /multi-leak\.txt:1/);

    const convMultiUnstaged = 'c-major3-multi-unstaged';
    env.addChild(convMultiUnstaged, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
    writeConvTranscript(convMultiUnstaged, [{ type: 'USER_INPUT', step_index: 1 }]);
    const denyMultiUnstaged = dispatchHookEvent('PreToolUse', {
      conversationId: convMultiUnstaged,
      workspacePaths: [cleanRepo],
      lastUserInput: '连续提交两个仓库',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `git -C "${cleanRepo}" commit --allow-empty -m ok && git -C "${dirtyRepo}" commit -am leak` }
      }
    }, { ...env, now: now + 50 });
    assert.equal(denyMultiUnstaged.decision, 'deny');
    assert.match(denyMultiUnstaged.reason, /unstaged-leak\.txt:1/);
  } finally {
    env.cleanup();
  }
});

test('Stop 已核验工程：同一候选的末位 fixer 退役较晚也不触发普通成员名门禁', () => {
  const env = createFixtureEnv();
  const now = Date.now();
  try {
    const workspaceRoot = join(env.root, 'ws-bp-verified');
    const conversationId = 'c-stop-bp-verified';
    mkdirSync(workspaceRoot);
    const proof = createBlueprintProof({ ...env, workspaceRoot, conversationId, now: now + 4000 });
    const started = initBlueprint({
      kind: 'engineering', goal: '核实收尾豁免', envCheck: { checked: true },
      phases: [{ id: 'P1', stages: {
        build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'fixer-final', writeScopes: ['src/a.mjs'], verifyCmd: 'npm test' }] }] },
        review: { invariants: ['导出值正确'] }, verify: { entryPoints: ['cli'] }, land: { regressionCmd: 'npm test' }
      } }]
    }, proof.opts());
    assert.equal(started.ok, true, JSON.stringify(started.validation));
    assert.equal(proof.land('P1').blueprintStatus, 'completed');
    const db = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
    try {
      const changed = db.prepare('UPDATE conversation_summaries SET last_modified_time=? WHERE parent_conversation_id=? AND agent_name=?')
        .run(new Date(now + 5000).toISOString(), conversationId, 'fixer-final');
      assert.equal(changed.changes, 1);
    } finally { db.close(); }
    const resVerified = dispatchHookEvent('Stop', {
      conversationId, workspacePaths: [workspaceRoot], terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true, continuationActive: false, executionNum: 0, lastUserInput: '收尾'
    }, { ...env, now: now + 6000 });
    assert.deepEqual(resVerified, {}, '有真实凭据的 completed 工程不应重复唤起补审');
  } finally {
    env.cleanup();
  }
});
