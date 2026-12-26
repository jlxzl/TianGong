import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeCurrentTurnDailyReview,
  countChangedLines,
  evaluateDailyReviewCommitGate,
  evaluateDailyReviewStopGate,
  isGeneratedCodePath,
  isGitCommitCommand,
  isLowRiskMetadataJsonPath
} from '../src/modules/quota-guard/daily-review-guard.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings.mjs';

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-daily-review-v2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'repo');
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  const settings = sanitizeSettings(structuredClone(DEFAULT_SETTINGS));
  return { workspaceRoot, dataDir, appDataDir, settings };
}

function writeTranscript(appDataDir, convId, entries) {
  const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
}

function makeBigEdit(path, lines = 35) {
  return {
    name: 'write_file',
    args: { Path: path, Content: Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join('\n') }
  };
}

test('isGeneratedCodePath 自动排除 openapi.json、*.gen.*、dist/ 与锁文件', () => {
  assert.equal(isGeneratedCodePath('docs/openapi.json'), true);
  assert.equal(isGeneratedCodePath('src/api/types.gen.ts'), true);
  assert.equal(isGeneratedCodePath('src/proto/order.pb.go'), true);
  assert.equal(isGeneratedCodePath('web/dist/bundle.js'), true);
  assert.equal(isGeneratedCodePath('pnpm-lock.yaml'), true);
  assert.equal(isGeneratedCodePath('src/core/task-board.mjs'), false);
  assert.equal(isGeneratedCodePath('src/ui/app.ts'), false);
});

test('isLowRiskMetadataJsonPath 识别纯版本元数据且不放过 scripts/dependencies 改动', () => {
  assert.equal(
    isLowRiskMetadataJsonPath('package.json', [{ target: '"version": "1.0.0"', replacement: '"version": "2.0.0"' }]),
    true
  );
  assert.equal(
    isLowRiskMetadataJsonPath('package.json', [{ target: '"scripts": {}', replacement: '"scripts": {"build": "x"}' }]),
    false
  );
});

test('isGitCommitCommand 与 countChangedLines 基础精度', () => {
  assert.equal(isGitCommitCommand('git commit -m "feat: ok"'), true);
  assert.equal(isGitCommitCommand('git status --short'), false);
  assert.equal(countChangedLines('a\nb\nc', 'a\nB\nc'), 1);
});

test('生成产物修改不触发审查阈值；实质业务文件达阈值时触发', () => {
  const genOnly = [
    { type: 'USER_INPUT', content: '重新生成 API 客户端' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/repo/openapi.json', 500),
        makeBigEdit('/repo/src/api/client.gen.ts', 400),
        makeBigEdit('/repo/dist/app.mjs', 300),
        makeBigEdit('/repo/pnpm-lock.yaml', 200)
      ]
    }
  ];
  const genRes = analyzeCurrentTurnDailyReview(genOnly);
  assert.equal(genRes.reachedThreshold, false);
  assert.equal(genRes.needsReview, false);
  assert.equal(genRes.substantiveFileCount, 0);

  const realEdits = [
    { type: 'USER_INPUT', content: '实现功能' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/repo/src/a.mjs', 25),
        makeBigEdit('/repo/src/b.mjs', 25),
        makeBigEdit('/repo/src/c.mjs', 25)
      ]
    }
  ];
  const realRes = analyzeCurrentTurnDailyReview(realEdits);
  assert.equal(realRes.reachedThreshold, true);
  assert.equal(realRes.needsReview, true);
  assert.equal(realRes.substantiveFileCount, 3);
});

test('独立只读审查完成、审后暖机 send_message 复审与审后定点小修均可顺利放行（零行段覆盖死锁）', (t) => {
  const { appDataDir } = makeFixture(t);
  const rootId = 'conv-root-review-ok';
  const reviewerId = 'conv-reviewer-sub-1';

  // 审查员仅做精准 diff 读取与回复（无需强读 5000 行全文）
  writeTranscript(appDataDir, reviewerId, [
    { type: 'USER_INPUT', content: '盲审 diff' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '/repo/src/a.mjs', StartLine: 1, EndLine: 40 } }] },
    { type: 'TOOL_RESULT', name: 'read_file', content: 'ok' },
    { type: 'PLANNER_RESPONSE', response: '复核完毕：0 Critical / 0 Major，仅 1 处低风险 Minor。' }
  ]);

  const entries = [
    { type: 'USER_INPUT', content: '实现模块' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/repo/src/a.mjs', 30),
        makeBigEdit('/repo/src/b.mjs', 30),
        makeBigEdit('/repo/src/c.mjs', 30)
      ]
    },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: { TypeName: 'research', Role: 'Coupling & Boundary Reviewer', Prompt: '请盲审当前 git diff' }
        }
      ]
    },
    {
      type: 'TOOL_RESULT',
      name: 'invoke_subagent',
      content: JSON.stringify({ conversationId: reviewerId })
    }
  ];

  // 第 1 轮审查完成后直接放行
  const res1 = analyzeCurrentTurnDailyReview(entries, { conversationId: rootId, appDataDir });
  assert.equal(res1.reachedThreshold, true);
  assert.equal(res1.needsReview, false);

  // 审后对已审文件做小修（10 行 < 60 行）：自动放行
  const entriesSmallFix = [
    ...entries,
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'edit_file', args: { Path: '/repo/src/a.mjs', Target: 'v1', Replacement: 'v1_fixed' } }]
    }
  ];
  const resSmallFix = analyzeCurrentTurnDailyReview(entriesSmallFix, { conversationId: rootId, appDataDir });
  assert.equal(resSmallFix.postReviewSmallFixExempt, true);
  assert.equal(resSmallFix.needsReview, false);

  // 审后新增实质大改后，通过 send_message 复用暖机审查员复审 -> 放行
  const entriesWarmRecheck = [
    ...entries,
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [makeBigEdit('/repo/src/d.mjs', 70)]
    },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'send_message', args: { Recipient: reviewerId, Message: '请复审修复后的增量 diff' } }]
    }
  ];
  const resWarm = analyzeCurrentTurnDailyReview(entriesWarmRecheck, { conversationId: rootId, appDataDir });
  assert.equal(resWarm.needsReview, false);
});

test('commit / Stop 双出口在上限 maxInterceptsPerBatch 后自动防死锁放行，且尊重 #skip-review', (t) => {
  const { workspaceRoot, dataDir, appDataDir, settings } = makeFixture(t);
  settings.modules.quotaGuard.dailyReview.maxInterceptsPerBatch = 2;
  const convId = 'conv-daily-gate-cap';
  writeTranscript(appDataDir, convId, [
    { type: 'USER_INPUT', content: '大改代码' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/project/repo/src/a.mjs', 30),
        makeBigEdit('/project/repo/src/b.mjs', 30),
        makeBigEdit('/project/repo/src/c.mjs', 30)
      ]
    }
  ]);

  const payload = { conversationId: convId, workspaceRoot, lastUserInput: '提交代码' };
  const ctx = { settings, dataDir, appDataDir, now: 1_700_000_200_000 };

  const hit1 = evaluateDailyReviewCommitGate(payload, {}, ctx);
  assert.equal(hit1?.decision, 'deny');
  assert.match(hit1.reason, /天工日常代码审查门禁·提交前拦截/);

  const hit2 = evaluateDailyReviewStopGate(payload, { ...ctx, now: ctx.now + 1000 });
  assert.equal(hit2?.decision, 'continue');
  assert.match(hit2.reason, /防死锁提示/);

  // 第 3 次达到上限自动放行，绝不锁死
  const pass3 = evaluateDailyReviewCommitGate(payload, {}, { ...ctx, now: ctx.now + 2000 });
  assert.equal(pass3, null);

  // #skip-review 首次即放行
  const convSkip = 'conv-daily-gate-skip';
  writeTranscript(appDataDir, convSkip, [
    { type: 'USER_INPUT', content: '紧急修复 #skip-review' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/project/repo/src/a.mjs', 30),
        makeBigEdit('/project/repo/src/b.mjs', 30),
        makeBigEdit('/project/repo/src/c.mjs', 30)
      ]
    }
  ]);
  const skipped = evaluateDailyReviewCommitGate(
    { conversationId: convSkip, workspaceRoot, lastUserInput: '紧急修复 #skip-review' },
    {},
    ctx
  );
  assert.equal(skipped, null);
});

test('盲审回归: 失败的 invoke_subagent 与暖机复用越权/空转录旧审查员不得免审放行', (t) => {
  const { appDataDir } = makeFixture(t);

  // 1) 审查派发立即失败（outcome.failed）时绝不能误判 reviewVerified=true
  const convFail = 'conv-dr-fail-invoke';
  const entriesFailInvoke = [
    { type: 'USER_INPUT', content: '改 3 个核心文件' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/project/repo/src/a.mjs', 30),
        makeBigEdit('/project/repo/src/b.mjs', 30),
        makeBigEdit('/project/repo/src/c.mjs', 30)
      ]
    },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: 'inv-fail', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '盲审本次改动' } }]
    },
    { type: 'TOOL_RESULT', tool_call_id: 'inv-fail', name: 'invoke_subagent', isError: true, content: 'Error: model unavailable' }
  ];
  const resFail = analyzeCurrentTurnDailyReview(entriesFailInvoke, { conversationId: convFail, appDataDir });
  assert.equal(resFail.needsReview, true, '派发失败的审查子代理不得放行');

  // 2) 仅通过 send_message 唤醒磁盘已知但存在越权写入或空转录的旧审查员，必须校验失败拦截
  const convWarmBad = 'conv-dr-warm-bad';
  const badRevId = 'sub-bad-reviewer-01';
  const subDir = join(appDataDir, 'brain', convWarmBad, '.system_generated', 'subagents');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, `${badRevId}.json`), JSON.stringify({
    conversationId: badRevId,
    role: 'Code Reviewer',
    typeName: 'research'
  }), 'utf8');
  writeTranscript(appDataDir, badRevId, [
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'edit_file', args: { Path: '/project/repo/src/a.mjs', Target: 'x', Replacement: 'y' } }]
    }
  ]);
  const entriesWarmBad = [
    { type: 'USER_INPUT', content: '修改核心文件后唤醒旧审查员' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        makeBigEdit('/project/repo/src/a.mjs', 30),
        makeBigEdit('/project/repo/src/b.mjs', 30),
        makeBigEdit('/project/repo/src/c.mjs', 30)
      ]
    },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'send_message', args: { Recipient: badRevId, Message: '请复审增量 diff' } }]
    }
  ];
  const resWarmBad = analyzeCurrentTurnDailyReview(entriesWarmBad, { conversationId: convWarmBad, appDataDir });
  assert.equal(resWarmBad.needsReview, true, '越权修改文件的旧审查员经 send_message 复用不得放行');
  assert.equal(resWarmBad.reasonCode, 'reviewer_invalid');
});
