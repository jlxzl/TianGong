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
  isLowRiskMetadataJsonPath,
  REVIEW_ANTI_SYCOPHANCY_MARKER
} from '../src/modules/quota-guard/daily-review-guard.mjs';
import { computeDispatchBriefRewrite } from '../src/modules/quota-guard/memory-delivery.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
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
  assert.match(hit1.reason, /反顺从偏置/);
  assert.match(hit1.reason, /无阻断缺陷 \/ 通过/);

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

test('PreToolUse 审查防凑数护栏: 自动补注 invoke_subagent 与 swarm.add 审查派工，不误伤普通调研/胶水/修复员且与记忆补注无冲突', (t) => {
  const { workspaceRoot, dataDir, appDataDir, settings } = makeFixture(t);
  const now = 1_700_000_300_000;
  const ctx = { settings, dataDir, appDataDir, now };

  // 1) research 审查员（Model=flash）：同时合并模型接管与防凑数护栏
  const revFlash = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'research', Model: 'flash', Role: 'Code Reviewer', Prompt: '请审查当前 git diff' }
    }
  }, ctx);
  assert.equal(revFlash.decision, 'allow');
  assert.equal(revFlash.overwrite?.Model, 'Gemini Helium (High)');
  assert.match(revFlash.overwrite?.Prompt || '', new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER));
  assert.match(revFlash.overwrite?.Prompt || '', /无阻断缺陷 \/ 通过/);

  // 2) research 显式具名模型 + 显式审查指令：不改写 Model，仍补注防凑数护栏
  const revExplicit = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'research', Model: 'Gemini Neon (High)', Role: 'Helper', Prompt: '请帮我盲审当前 git diff 的竞态风险' }
    }
  }, ctx);
  assert.equal(revExplicit.decision, 'allow');
  assert.equal(revExplicit.overwrite?.Model, undefined);
  assert.match(revExplicit.overwrite?.Prompt || '', new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER));

  // 3) 幂等校验：已含护栏标记时不重复追加
  const revIdempotent = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: {
        TypeName: 'research',
        Model: 'Gemini Neon (High)',
        Role: 'Code Reviewer',
        Prompt: `请审查当前 git diff\n${REVIEW_ANTI_SYCOPHANCY_MARKER}已有护栏`
      }
    }
  }, ctx);
  assert.equal(revIdempotent.overwrite, undefined);

  // 4) self 显式 [readonly] + 审查指令 / 「只读审查：」前缀：补注防凑数护栏；普通 [readonly] 查阅不误补注
  const revSelfReadonly = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'Gemini Neon (High)', Role: 'Helper', Prompt: '[readonly]\n请独立审查权限边界改动' }
    }
  }, ctx);
  assert.match(revSelfReadonly.overwrite?.Prompt || '', new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER));

  const plainSelfReadonly = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'Gemini Neon (High)', Role: 'Helper', Prompt: '[readonly]\n核对暗色主题配色与令牌是否一致' }
    }
  }, ctx);
  assert.equal(plainSelfReadonly.overwrite, undefined, '普通 [readonly] 查阅不得误补注防凑数护栏');

  // 5) 反例：普通调研提及 review-checklist.md、browser、[delegate] 胶水均不得误补注防凑数护栏
  const normalResearch = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'research', Model: 'Gemini Neon (High)', Role: 'Codebase Researcher', Prompt: '查一下 review-checklist.md 在哪些文件被引用' }
    }
  }, ctx);
  assert.equal(normalResearch.overwrite, undefined, '普通查阅 review-checklist.md 的调研子代理不得误加防凑数护栏');

  const delegateCall = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'Gemini Neon (High)', Role: 'Glue 核验', Prompt: '[delegate]\n写范围: src/a.mjs\n更新审查文案' }
    }
  }, ctx);
  assert.match(delegateCall.overwrite?.Prompt || '', /【天工胶水委派】/);
  assert.doesNotMatch(delegateCall.overwrite?.Prompt || '', new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER));

  const browserCall = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'browser', Model: 'Gemini Neon (High)', Role: 'UI Verifier', Prompt: '打开本地页面验收' }
    }
  }, ctx);
  assert.equal(browserCall.overwrite, undefined);

  const fixerRoleCall = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'self', Model: 'Gemini Neon (High)', Role: 'review-fixer', Prompt: '请核实并修复以下两个审查缺陷' }
    }
  }, ctx);
  assert.equal(fixerRoleCall.overwrite, undefined, 'review-fixer 等修复角色不得误注审查护栏');

  // 5.5) 安全边界回归：Prompt / brief 含疑似凭据样本时，放弃文本尾注而不污染整份 overwrite（模型降档与自动补填必须保留）
  const fakeApiKey = ['api_key', '=', 'AbcDef1234567890XyZ'].join('');
  const revWithSecret = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'invoke_subagent',
      args: {
        TypeName: 'research',
        Model: 'flash',
        Role: 'Code Reviewer',
        Prompt: `请审查脱敏规则，测试样本 ${fakeApiKey}`
      }
    }
  }, ctx);
  assert.equal(revWithSecret.decision, 'allow');
  assert.equal(revWithSecret.overwrite?.Model, 'Gemini Helium (High)', '含凭据样本时必须保留模型接管，绝不被 dispatch 整对象丢弃');
  assert.equal(revWithSecret.overwrite?.Prompt, undefined, '含凭据样本时应安全放弃文本尾注');

  const fakePassword = ['password', '=', 'SampleSecretValue987'].join('');
  const autoFillSecretSettings = sanitizeSettings(structuredClone(DEFAULT_SETTINGS));
  autoFillSecretSettings.modules.quotaGuard.modelRouting.autoFillModelByRoleName = true;
  const swarmWithSecret = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: {
        action: 'add',
        name: 'review-core',
        brief: `审查鉴权逻辑，脱敏样本 ${fakePassword}`
      }
    }
  }, { ...ctx, settings: autoFillSecretSettings });
  assert.equal(swarmWithSecret.decision, 'allow');
  assert.equal(swarmWithSecret.overwrite?.model, 'gemini-4-neon-xhigh', 'swarm.add 含凭据样本时必须保留规则 7 自动补填的 model');
  assert.equal(swarmWithSecret.overwrite?.brief, undefined, 'swarm.add 含凭据样本时应安全放弃 brief 护栏尾注');

  // 6) swarm.add：审查 worker 带 brief 自动补注，空 brief / fixer 不误改写
  const swarmExplicit = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'code-reviewer', model: 'gemini-4-neon-xhigh', brief: '盲审本次改动并输出结论' }
    }
  }, ctx);
  assert.equal(swarmExplicit.decision, 'allow');
  assert.match(swarmExplicit.overwrite?.brief || '', new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER));

  const autoFillSettings = sanitizeSettings(structuredClone(DEFAULT_SETTINGS));
  autoFillSettings.modules.quotaGuard.modelRouting.autoFillModelByRoleName = true;
  const swarmAutoFill = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'review-core', brief: '审查核心链路' }
    }
  }, { ...ctx, settings: autoFillSettings });
  assert.equal(swarmAutoFill.decision, 'allow');
  assert.equal(swarmAutoFill.overwrite?.model, 'gemini-4-neon-xhigh');
  assert.match(swarmAutoFill.overwrite?.brief || '', new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER));

  const swarmEmptyBrief = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'review-core', model: 'gemini-4-neon-xhigh' }
    }
  }, ctx);
  assert.equal(swarmEmptyBrief.overwrite, undefined);

  const swarmFixer = dispatchHookEvent('PreToolUse', {
    conversationId: 'conv-guard-1',
    workspacePaths: [workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'fix-review', model: 'gemini-4-helium-xhigh', brief: '修复审查问题' }
    }
  }, ctx);
  assert.equal(swarmFixer.overwrite, undefined);

  // 7) 耦合回归：swarm.add 记忆派工补注必须保留 baseOverwrite.brief 中的防凑数护栏，且选条只匹配原始 brief 不受护栏文本干扰
  const merged = computeDispatchBriefRewrite(
    { name: 'code-reviewer', brief: '盲审本次单测时间戳改动' },
    [
      {
        id: 27,
        scope: 'project',
        memoryType: 'lesson',
        title: '时间敏感单测禁止硬编码过时时间戳',
        condition: '涉及时间窗的单测',
        keywords: ['单测', '时间戳'],
        filePath: 'memory/project/review.md',
        tier: 'T1'
      },
      {
        id: 99,
        scope: 'project',
        memoryType: 'lesson',
        title: '无关条目仅匹配护栏字面',
        condition: '仅在护栏里出现的词',
        keywords: ['无阻断缺陷'],
        filePath: 'memory/project/unrelated.md',
        tier: 'T1'
      }
    ],
    { baseOverwrite: swarmExplicit.overwrite }
  );
  assert.ok(merged?.overwrite?.brief, '记忆派工补注应成功返回合并后的 brief');
  assert.match(merged.overwrite.brief, new RegExp(REVIEW_ANTI_SYCOPHANCY_MARKER), '记忆派工补注不得覆盖丢失防凑数护栏');
  assert.match(merged.overwrite.brief, /#27/, '应同时包含匹配原始 brief 的记忆补注');
  assert.doesNotMatch(merged.overwrite.brief, /#99/, '护栏尾注文本不得污染记忆关键词选条');
});

test('日常审查门禁自动按需挂接仓库 PRODUCT.md / DESIGN.md / SECURITY.md 路径，无文档时保持静默', (t) => {
  const { workspaceRoot, dataDir, appDataDir, settings } = makeFixture(t);
  const convNoDoc = 'conv-no-principle-doc';
  writeTranscript(appDataDir, convNoDoc, [
    { type: 'USER_INPUT', step_index: 1, created_at: '2026-12-26T10:00:00Z' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: '2026-12-26T10:00:01Z',
      tool_calls: [makeBigEdit('src/a.mjs', 30), makeBigEdit('src/b.mjs', 30), makeBigEdit('src/c.mjs', 30)]
    },
    { type: 'GENERIC', step_index: 3, status: 'DONE', content: 'ok' },
    { type: 'GENERIC', step_index: 4, status: 'DONE', content: 'ok' },
    { type: 'GENERIC', step_index: 5, status: 'DONE', content: 'ok' }
  ]);
  const resNoDoc = evaluateDailyReviewStopGate(
    { conversationId: convNoDoc, workspaceRoot, lastUserInput: '实现新逻辑' },
    { settings, dataDir, appDataDir }
  );
  assert.equal(resNoDoc?.decision, 'continue');
  assert.doesNotMatch(resNoDoc.reason, /项目原则与威胁模型/, '仓库无原则文档时不输出该行');

  mkdirSync(join(workspaceRoot, 'docs'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'docs', 'PRODUCT.md'), '# 产品原则\n', 'utf8');
  writeFileSync(join(workspaceRoot, 'docs', 'SECURITY.md'), '# 安全威胁模型\n', 'utf8');
  const convWithDoc = 'conv-with-principle-doc';
  writeTranscript(appDataDir, convWithDoc, [
    { type: 'USER_INPUT', step_index: 1, created_at: '2026-12-26T10:05:00Z' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: '2026-12-26T10:05:01Z',
      tool_calls: [makeBigEdit('src/a.mjs', 30), makeBigEdit('src/b.mjs', 30), makeBigEdit('src/c.mjs', 30)]
    },
    { type: 'GENERIC', step_index: 3, status: 'DONE', content: 'ok' },
    { type: 'GENERIC', step_index: 4, status: 'DONE', content: 'ok' },
    { type: 'GENERIC', step_index: 5, status: 'DONE', content: 'ok' }
  ]);
  const resWithDoc = evaluateDailyReviewStopGate(
    { conversationId: convWithDoc, workspaceRoot, lastUserInput: '实现新逻辑' },
    { settings, dataDir, appDataDir }
  );
  assert.equal(resWithDoc?.decision, 'continue');
  assert.match(resWithDoc.reason, /项目原则与威胁模型/, '应按需附加原则与威胁模型文档行');
  assert.match(resWithDoc.reason, /docs\/PRODUCT\.md/);
  assert.match(resWithDoc.reason, /docs\/SECURITY\.md/);
});
