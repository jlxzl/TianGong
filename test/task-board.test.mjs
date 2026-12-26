import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatTaskBoardCompactionMessage,
  parseTaskBoardCheckboxes,
  readWorkspaceTaskBoard
} from '../src/core/task-board.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings.mjs';
import { handlePreInvocation } from '../src/modules/quota-guard/pre-invocation.mjs';
import { handleStop } from '../src/modules/quota-guard/stop.mjs';

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-task-board-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  mkdirSync(join(workspaceRoot, '.tiangong'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  const settings = sanitizeSettings(structuredClone(DEFAULT_SETTINGS));
  return { workspaceRoot, dataDir, appDataDir, settings };
}

function writeTranscript(appDataDir, convId, lines) {
  const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, 'transcript.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

test('parseTaskBoardCheckboxes 准确统计勾选态并忽略围栏代码块内的示例', () => {
  const md = [
    '# 任务看板',
    '- [x] 完成数据库结构设计',
    '- [ ] 实现后端导出接口',
    '```markdown',
    '- [ ] 代码块里的假未勾选项',
    '```',
    '- [ ] 前端页面实机验证'
  ].join('\n');
  const parsed = parseTaskBoardCheckboxes(md);
  assert.equal(parsed.doneCount, 1);
  assert.equal(parsed.uncheckedCount, 2);
  assert.equal(parsed.totalItems, 3);
  assert.deepEqual(parsed.uncheckedSamples, ['实现后端导出接口', '前端页面实机验证']);
});

test('readWorkspaceTaskBoard 优先读 task-board.md、支持 execution-board.md 回退与长度裁剪', (t) => {
  const { workspaceRoot } = makeFixture(t);
  writeFileSync(join(workspaceRoot, '.tiangong', 'execution-board.md'), '# 交接板\n- [ ] 续跑任务A\n', 'utf8');

  const fallback = readWorkspaceTaskBoard(workspaceRoot, { includeExecutionFallback: true });
  assert.ok(fallback);
  assert.equal(fallback.isTaskBoard, false);
  assert.equal(fallback.relPath, '.tiangong/execution-board.md');

  const strictNone = readWorkspaceTaskBoard(workspaceRoot, { includeExecutionFallback: false });
  assert.equal(strictNone, null);

  const fakeToken = 'ghp_' + '123456789012345678901234567890123456';
  writeFileSync(
    join(workspaceRoot, '.tiangong', 'task-board.md'),
    `# 轻量看板\n- [x] 已完成步骤\n- [ ] 剩余步骤 token=${fakeToken}\n`,
    'utf8'
  );
  const board = readWorkspaceTaskBoard(workspaceRoot);
  assert.ok(board);
  assert.equal(board.isTaskBoard, true);
  assert.equal(board.relPath, '.tiangong/task-board.md');
  assert.equal(board.doneCount, 1);
  assert.equal(board.uncheckedCount, 1);
  assert.equal(board.excerpt.includes(fakeToken.slice(0, 14)), false);

  const msg = formatTaskBoardCompactionMessage(board, 2);
  assert.match(msg, /天工压缩后锚点重注·任务看板/);
  assert.match(msg, /第 2 次原生上下文压缩/);
  assert.match(msg, /进度 1\/2/);
});

test('PreInvocation 正常无压缩零注入；原生压缩后自动重注 .tiangong/task-board.md 且按压缩次数去重', (t) => {
  const { workspaceRoot, dataDir, appDataDir, settings } = makeFixture(t);
  const convId = 'conv-task-board-compact-1';
  writeFileSync(join(workspaceRoot, '.tiangong', 'task-board.md'), '# 目标\n- [x] 步骤1\n- [ ] 步骤2\n', 'utf8');
  writeTranscript(appDataDir, convId, [{ type: 'USER_INPUT', content: '开始干活' }]);

  const ctx = { settings, dataDir, appDataDir, now: 1_700_000_000_000 };
  const payload = { conversationId: convId, invocationNum: 1, workspaceRoot, lastUserInput: '继续实现' };

  // 0 次压缩：零注入
  const res0 = handlePreInvocation(payload, ctx);
  assert.equal((res0.injectSteps || []).some((s) => s?.systemMessage?.systemMessage?.includes('任务看板')), false);

  // 发生第 1 次原生压缩：自动重注
  writeTranscript(appDataDir, convId, [
    { type: 'USER_INPUT', content: '开始干活' },
    { type: 'CHECKPOINT', content: 'summary' }
  ]);
  const res1 = handlePreInvocation(payload, { ...ctx, now: ctx.now + 1000 });
  const injected1 = (res1.injectSteps || []).find((s) => s?.systemMessage?.systemMessage?.includes('任务看板'));
  assert.ok(injected1, '第 1 次原生压缩后应自动重注任务看板');
  assert.match(injected1.systemMessage.systemMessage, /步骤2/);

  // 同一次压缩内下一轮不重复注入
  const res1Again = handlePreInvocation(payload, { ...ctx, now: ctx.now + 2000 });
  assert.equal((res1Again.injectSteps || []).some((s) => s?.systemMessage?.systemMessage?.includes('任务看板')), false);

  // 发生第 2 次原生压缩：再次自动重注
  writeTranscript(appDataDir, convId, [
    { type: 'USER_INPUT', content: '开始干活' },
    { type: 'CHECKPOINT', content: 'summary 1' },
    { type: 'CHECKPOINT', content: 'summary 2' }
  ]);
  const res2 = handlePreInvocation(payload, { ...ctx, now: ctx.now + 3000 });
  const injected2 = (res2.injectSteps || []).find((s) => s?.systemMessage?.systemMessage?.includes('第 2 次原生上下文压缩'));
  assert.ok(injected2, '第 2 次原生压缩后应再次自动重注任务看板');
});

test('Stop 门禁对未勾选 task-board.md 温和提醒一次；勾选完毕、声明 BLOCKED 或带 #skip-plan 立即放行', (t) => {
  const { workspaceRoot, dataDir, appDataDir, settings } = makeFixture(t);
  settings.modules.quotaGuard.dailyReview.enabled = false;
  settings.modules.quotaGuard.liveVerification.enabled = false;
  const convId = 'conv-task-board-stop-1';
  const boardPath = join(workspaceRoot, '.tiangong', 'task-board.md');
  writeFileSync(boardPath, '# 看板\n- [x] 已完成\n- [ ] 待收尾项\n', 'utf8');
  writeTranscript(appDataDir, convId, [
    { type: 'USER_INPUT', content: '执行任务' },
    { type: 'PLANNER_RESPONSE', response: '已经做完了。' }
  ]);

  const basePayload = {
    conversationId: convId,
    workspaceRoot,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false,
    executionNum: 0,
    lastUserInput: '执行任务'
  };
  const ctx = { settings, dataDir, appDataDir, now: 1_700_000_100_000 };

  // 首次触发温和提醒
  const r1 = handleStop(basePayload, ctx);
  assert.equal(r1.decision, 'continue');
  assert.match(r1.reason, /天工任务看板收尾提醒/);
  assert.match(r1.reason, /待收尾项/);

  // 相同内容第二次去重直接放行（绝不死锁）
  const r2 = handleStop(basePayload, { ...ctx, now: ctx.now + 1000 });
  assert.deepEqual(r2, {});

  // 改写看板引入新未勾选项，附带 #skip-plan 直接跳过
  writeFileSync(boardPath, '# 看板\n- [ ] 新未勾选项\n', 'utf8');
  const rSkip = handleStop({ ...basePayload, lastUserInput: '先这样 #skip-plan' }, { ...ctx, now: ctx.now + 2000 });
  assert.deepEqual(rSkip, {});

  // 明确声明 BLOCKED 时直接放行
  writeTranscript(appDataDir, convId, [
    { type: 'USER_INPUT', content: '继续' },
    { type: 'PLANNER_RESPONSE', response: '当前因上游测试环境缺失，状态为 BLOCKED，未闭环清单见下方。' }
  ]);
  const rBlocked = handleStop(basePayload, { ...ctx, now: ctx.now + 3000 });
  assert.deepEqual(rBlocked, {});

  // 全部勾选后直接放行
  writeFileSync(boardPath, '# 看板\n- [x] 全部搞定\n', 'utf8');
  writeTranscript(appDataDir, convId, [
    { type: 'USER_INPUT', content: '继续' },
    { type: 'PLANNER_RESPONSE', response: '全部完成。' }
  ]);
  const rDone = handleStop(basePayload, { ...ctx, now: ctx.now + 4000 });
  assert.deepEqual(rDone, {});
});
