import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { cloneDefaults, loadSettings, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';
import {
  analyzeCurrentTurnVerification,
  classifyShellCommand,
  isScratchOrTempPath,
  isSubstantiveCodePath
} from '../src/modules/quota-guard/live-verification-guard.mjs';

function createStopTestEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-live-verify-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'app_data');
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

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
  sumDb.close();

  function addChild(childId, agentName, parentId, killed = 0, status = 'CASCADE_RUN_STATUS_IDLE', lastModified = '2026-12-04 12:00:00') {
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
      childId, agentName, parentId, killed, status, lastModified
    );
    db.close();
  }

  function writeTranscript(conversationId, entries) {
    const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    const lines = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(filePath, lines, 'utf8');
    return filePath;
  }

  function setQuota({ fiveHourPct = 80, weeklyPct = 85, now = Date.now() }) {
    const items = [
      {
        id: 'test::gemini-5h',
        active: true,
        lastAt: now - 60_000,
        resetTimeMs: now + 3600_000,
        checkpoints: [{ atMs: now - 60_000, fraction: fiveHourPct / 100 }]
      },
      {
        id: 'test::gemini-weekly',
        active: true,
        lastAt: now - 60_000,
        resetTimeMs: now + 86400_000,
        checkpoints: [{ atMs: now - 60_000, fraction: weeklyPct / 100 }]
      }
    ];
    writeFileSync(quotaSamplesPath, JSON.stringify(items), 'utf8');
  }

  return {
    dataDir,
    appDataDir,
    quotaSamplesPath,
    addChild,
    writeTranscript,
    setQuota,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/** 模拟 Antigravity transcript.jsonl 中双层 JSON 字符串化 args 的真实格式 */
function encodedArgs(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = JSON.stringify(v);
  }
  return out;
}

test('isSubstantiveCodePath: 精准区分业务源码/工程配置与文档/测试/临时产物', () => {
  // 应计入实质性改动
  assert.equal(isSubstantiveCodePath('d:\\proj\\src\\core\\engine.mjs'), true);
  assert.equal(isSubstantiveCodePath('"d:\\\\proj\\\\src\\\\ui\\\\app.ts"'), true);
  assert.equal(isSubstantiveCodePath('src/components/Table.tsx'), true);
  assert.equal(isSubstantiveCodePath('src/ui/index.html'), true);
  assert.equal(isSubstantiveCodePath('src/ui/styles.css'), true);
  assert.equal(isSubstantiveCodePath('backend/Services/OrderService.cs'), true);
  assert.equal(isSubstantiveCodePath('scripts/sync.py'), true);
  assert.equal(isSubstantiveCodePath('hooks.json'), true);
  assert.equal(isSubstantiveCodePath('package.json'), true);
  assert.equal(isSubstantiveCodePath('Dockerfile'), true);

  // 应排除（文档、图片、锁文件、测试文件、Artifact/Temp 目录）
  assert.equal(isSubstantiveCodePath('README.md'), false);
  assert.equal(isSubstantiveCodePath('CHANGELOG.md'), false);
  assert.equal(isSubstantiveCodePath('skills/relay/SKILL.md'), false);
  assert.equal(isSubstantiveCodePath('docs/design.md'), false);
  assert.equal(isSubstantiveCodePath('package-lock.json'), false);
  assert.equal(isSubstantiveCodePath('pnpm-lock.yaml'), false);
  assert.equal(isSubstantiveCodePath('assets/logo.svg'), false);
  assert.equal(isSubstantiveCodePath('test/live-verification-guard.test.mjs'), false);
  assert.equal(isSubstantiveCodePath('src/utils/calc.spec.ts'), false);
  assert.equal(isSubstantiveCodePath('backend/tests/test_order.py'), false);
  assert.equal(isSubstantiveCodePath('C:\\Users\\demo\\.gemini\\antigravity\\brain\\abc\\scratch\\probe.mjs'), false);
  assert.equal(isSubstantiveCodePath('C:\\Users\\demo\\AppData\\Local\\Temp\\verify.mjs'), false);
  assert.equal(isSubstantiveCodePath('.claude/execution-board.md'), false);
  assert.equal(isSubstantiveCodePath('.claude/relay-state.json'), false);
});

test('classifyShellCommand: 准确区分日常非验证、纯构建/单测与真实入口实机运行', () => {
  // 日常命令 -> ignored（即使文件名含 e2e / integration / live 也绝不误判为实机验证）
  assert.equal(classifyShellCommand('git status --short'), 'ignored');
  assert.equal(classifyShellCommand('git diff test/e2e.test.mjs'), 'ignored');
  assert.equal(classifyShellCommand('rg integration src/'), 'ignored');
  assert.equal(classifyShellCommand('npm ci && node -v'), 'ignored');
  assert.equal(classifyShellCommand('dotnet restore'), 'ignored');

  // 纯构建 / Lint / 类型检查 / 单元测试 -> build_or_unit
  assert.equal(classifyShellCommand('npm run build'), 'build_or_unit');
  assert.equal(classifyShellCommand('npm run build && npm test'), 'build_or_unit');
  assert.equal(classifyShellCommand('node --test test/live-verification-guard.test.mjs'), 'build_or_unit');
  assert.equal(classifyShellCommand('node scripts/build.mjs'), 'build_or_unit');
  assert.equal(classifyShellCommand('npx tsc --noEmit && npx eslint src/'), 'build_or_unit');
  assert.equal(classifyShellCommand('npx vitest run'), 'build_or_unit');
  assert.equal(classifyShellCommand('dotnet build && dotnet test'), 'build_or_unit');
  assert.equal(classifyShellCommand('pytest tests/unit/test_calc.py'), 'build_or_unit');
  assert.equal(classifyShellCommand('cargo clippy && cargo test'), 'build_or_unit');
  assert.equal(classifyShellCommand('cmd /c "npm test"'), 'build_or_unit');
  assert.equal(classifyShellCommand('pwsh -NoProfile -Command "npm run build"'), 'build_or_unit');

  // 真实入口运行 / 接口实测 / E2E / 冒烟 -> live
  assert.equal(classifyShellCommand('node dist/hook-dispatch.mjs Stop'), 'live');
  assert.equal(classifyShellCommand('echo "{}" | node dist/hook-dispatch.mjs Stop'), 'live');
  assert.equal(classifyShellCommand('node -e "import(\'./dist/hook-dispatch.mjs\').then(console.log)"'), 'live');
  assert.equal(classifyShellCommand('curl -s http://127.0.0.1:8080/health'), 'live');
  assert.equal(classifyShellCommand('Invoke-RestMethod http://127.0.0.1:5000/api/ping'), 'live');
  assert.equal(classifyShellCommand('dotnet run --project src/App'), 'live');
  assert.equal(classifyShellCommand('python src/main.py --sample data/real.json'), 'live');
  assert.equal(classifyShellCommand('npx playwright test'), 'live');
  assert.equal(classifyShellCommand('npm run test:e2e'), 'live');
  assert.equal(classifyShellCommand('npm run build && npm test && node dist/cli.mjs --smoke'), 'live');
});

test('analyzeCurrentTurnVerification: 兼容真实双层 JSON 参数、多轮边界、改后重验与 MCP/Browser 工具', () => {
  // 1. 旧轮改过源码，但本轮为纯问答 -> 不触发
  const qaOnly = analyzeCurrentTurnVerification([
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '帮我改引擎代码'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\engine.mjs' }) }]
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      content: '解释下这段逻辑'
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: encodedArgs({ Path: 'd:\\proj\\src\\engine.mjs' }) }]
    }
  ]);
  assert.equal(qaOnly.hasSubstantiveWrite, false);

  // 2. 先实机跑通，后又二次改源码且只跑了单测 -> 旧实机记录作废，应判定为仅跑构建/单测
  const staleLive = analyzeCurrentTurnVerification([
    { step_index: 10, type: 'USER_INPUT', content: '重构路由并验证' },
    {
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: encodedArgs({
            cwd: 'd:\\proj',
            edits: [{ path: 'src/router.mjs', hunks: [] }]
          })
        }
      ]
    },
    {
      step_index: 12,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'run_command', args: encodedArgs({ CommandLine: 'node dist/server.mjs --probe' }) }
      ]
    },
    {
      step_index: 13,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\router.mjs' }) }
      ]
    },
    {
      step_index: 14,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_run_checks',
          args: encodedArgs({
            commands: [{ command: 'npm run build' }, { command: 'npm test' }]
          })
        }
      ]
    }
  ]);
  assert.equal(staleLive.hasSubstantiveWrite, true);
  assert.equal(staleLive.hasBuildOrUnitAfterWrite, true);
  assert.equal(staleLive.hasLiveAfterWrite, false);
  assert.deepEqual(staleLive.substantiveFiles, ['router.mjs']);

  // 3. apply_edits 带 dryRun: true 不算写入；非 dryRun 且自带真实 verify 算实机通过
  const dryRunOnly = analyzeCurrentTurnVerification([
    { step_index: 20, type: 'USER_INPUT', content: '预演修改' },
    {
      step_index: 21,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: encodedArgs({
            cwd: 'd:\\proj',
            dryRun: true,
            edits: [{ path: 'src/app.mjs', hunks: [] }]
          })
        }
      ]
    }
  ]);
  assert.equal(dryRunOnly.hasSubstantiveWrite, false);

  // 4. 改完后调用 dev_server_start 或派 browser 子代理 -> 视为已做实机验证
  const viaDevServer = analyzeCurrentTurnVerification([
    { step_index: 30, type: 'USER_INPUT', content: '改接口并验证' },
    {
      step_index: 31,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'write_file', args: encodedArgs({ Path: 'd:\\proj\\src\\api.mjs' }) }]
    },
    {
      step_index: 32,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: encodedArgs({
            ServerName: 'tiangong_tiangong',
            ToolName: 'dev_server_start',
            Arguments: { id: 'web' }
          })
        }
      ]
    }
  ]);
  assert.equal(viaDevServer.hasSubstantiveWrite, true);
  assert.equal(viaDevServer.hasLiveAfterWrite, true);

  const viaBrowser = analyzeCurrentTurnVerification([
    { step_index: 40, type: 'USER_INPUT', content: '改页面样式' },
    {
      step_index: 41,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\ui\\styles.css' }) }]
    },
    {
      step_index: 42,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: encodedArgs({ TypeName: 'browser', Role: 'UI Verifier', Prompt: '检查页面' })
        }
      ]
    }
  ]);
  assert.equal(viaBrowser.hasSubstantiveWrite, true);
  assert.equal(viaBrowser.hasLiveAfterWrite, true);

  // 5. 回归：compact 版 transcript.jsonl 截断超长 edits 与 CommandLine 时仍能通过 GENERIC 摘要与前缀解包精准识别
  const truncatedCompact = analyzeCurrentTurnVerification([
    { step_index: 50, type: 'USER_INPUT', content: '批量重构核心模块' },
    {
      step_index: 51,
      type: 'PLANNER_RESPONSE',
      truncated_fields: ['tool_calls'],
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: {
            cwd: '"d:\\\\proj"',
            edits: '[{"hunks":[{"replacement":"very long code...\n<truncated 12000 bytes>'
          }
        }
      ]
    },
    {
      step_index: 52,
      type: 'GENERIC',
      content: 'Applied edits to 2 file(s):\n- src/core/engine.mjs: updated (2 matches), lines +10\n- README.md: updated (1 match), lines +2'
    },
    {
      step_index: 53,
      type: 'PLANNER_RESPONSE',
      truncated_fields: ['tool_calls'],
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: '"npm run build && npm test -- --test-name-pattern=\\"...\\"\n<truncated 1500 bytes>'
          }
        }
      ]
    }
  ]);
  assert.equal(truncatedCompact.hasSubstantiveWrite, true);
  assert.deepEqual(truncatedCompact.substantiveFiles, ['engine.mjs']);
  assert.equal(truncatedCompact.hasBuildOrUnitAfterWrite, true);
  assert.equal(truncatedCompact.hasLiveAfterWrite, false);

  // 6. 回归：完整 apply_edits 自带 verify 实机命令时，紧邻 GENERIC 摘要不得覆写已验证状态
  const applyWithLiveVerify = analyzeCurrentTurnVerification([
    { step_index: 60, type: 'USER_INPUT', content: '改配置并立即实机探针' },
    {
      step_index: 61,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: encodedArgs({
            cwd: 'd:\\proj',
            edits: [{ path: 'src/core/engine.mjs', hunks: [] }],
            verify: 'node dist/cli.mjs --probe'
          })
        }
      ]
    },
    {
      step_index: 62,
      type: 'GENERIC',
      content: 'Applied edits to 1 file(s):\n- src/core/engine.mjs: updated (1 match), lines +3'
    }
  ]);
  assert.equal(applyWithLiveVerify.hasSubstantiveWrite, true);
  assert.equal(applyWithLiveVerify.hasLiveAfterWrite, true);
});

test('Stop 实机验证门禁回归：自动联动同目录 transcript_full.jsonl 补全截断的 tool_calls', () => {
  const env = createStopTestEnv();
  const now = 1_796_210_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 85, now });
    const convId = 'c-live-hydrate-full';
    const compactPath = env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', content: '大改并测试' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        truncated_fields: ['tool_calls'],
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: '"d:\\\\proj"',
              edits: '[{"hunks":[{"replacement":"truncated...\n<truncated 9999 bytes>'
            }
          }
        ]
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'npm test' }) }]
      }
    ]);
    // 同目录写入原生结构化 transcript_full.jsonl（args.edits 直接为对象数组）
    const fullPath = join(compactPath, '..', 'transcript_full.jsonl');
    writeFileSync(fullPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '大改并测试' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: 'd:\\proj',
              edits: [{ path: 'src/core/dispatcher.mjs', hunks: [] }]
            }
          }
        ]
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
      })
    ].join('\n') + '\n', 'utf8');

    const res = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: compactPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '大改并测试'
    }, { ...env, now });

    assert.equal(res.decision, 'continue');
    assert.match(res.reason, /dispatcher\.mjs/);
    assert.match(res.reason, /仅执行了构建\/静态检查\/单元测试/);
  } finally {
    env.cleanup();
  }
});

test('SessionStart 与 Stop 实机验证门禁集成：拦截、单次去重、改后重触发、逃生口与全面豁免', () => {
  const env = createStopTestEnv();
  const now = 1_796_200_000_000;
  try {
    env.setQuota({ fiveHourPct: 80, weeklyPct: 85, now });

    // 1. SessionStart 默认同步实机流程验证开启态与第 7 节引用；关闭开关后显式标明关闭以覆盖常驻规则第 7 节
    const startDefault = dispatchHookEvent('SessionStart', { conversationId: 'c-start-1' }, { ...env, now });
    const startMsg = startDefault.injectSteps[0].systemMessage.systemMessage;
    assert.match(startMsg, /实机流程验证: 开启（含 Stop 兜底门禁）/);
    assert.match(startMsg, /常驻规则第 7 节/);
    assert.match(startMsg, /高危风险/);

    const disabledSettings = cloneDefaults();
    disabledSettings.modules.quotaGuard.liveVerification.enabled = false;
    const startOff = dispatchHookEvent('SessionStart', { conversationId: 'c-start-2' }, {
      ...env,
      settings: disabledSettings,
      now
    });
    assert.match(startOff.injectSteps[0].systemMessage.systemMessage, /实机流程验证: 关闭/);

    // 2. 改了核心逻辑后仅跑 npm run build && npm test -> Stop 拦截 1 次并记审计事件
    const convId = 'c-live-unit-only';
    const transcriptPath = env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', content: '实现订单拆单算法' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\splitter.mjs' }) }]
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'npm run build && npm test' }) }]
      }
    ]);

    const firstStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '实现订单拆单算法'
    }, { ...env, now });

    assert.equal(firstStop.decision, 'continue');
    assert.match(firstStop.reason, /天工实机验证门禁/);
    assert.match(firstStop.reason, /splitter\.mjs/);
    assert.match(firstStop.reason, /仅执行了构建\/静态检查\/单元测试/);

    const events = readEvents({ dataDir: env.dataDir });
    assert.ok(events.some((e) => e.rule === 'stop_require_live_verification' && e.action === 'continue'));

    // 3. 三重防死循环：同一批改动再次 Stop 或 continuationActive=true 时直接放行
    const dupStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '实现订单拆单算法'
    }, { ...env, now });
    assert.deepEqual(dupStop, {}, '同一批代码改动不应重复拦截第 2 次');

    // 4. 新一轮再次改了代码且完全未跑任何命令 -> 重新生效拦截，提示未执行任何验证
    env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', content: '实现订单拆单算法' },
      { step_index: 5, type: 'USER_INPUT', content: '再修一下边界条件' },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\splitter.mjs' }) }]
      }
    ]);
    const secondWaveStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '再修一下边界条件'
    }, { ...env, now });
    assert.equal(secondWaveStop.decision, 'continue');
    assert.match(secondWaveStop.reason, /尚未运行任何构建测试或实机流程验证/);

    // 5. 补跑真实入口命令后 -> 干净放行
    env.writeTranscript(convId, [
      { step_index: 5, type: 'USER_INPUT', content: '再修一下边界条件' },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\splitter.mjs' }) }]
      },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: encodedArgs({ CommandLine: 'node dist/cli.mjs split --input sample.json' }) }]
      }
    ]);
    const afterLiveStop = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '再修一下边界条件'
    }, { ...env, now });
    assert.deepEqual(afterLiveStop, {});

    // 6. 逃生口 #skip-verify 放行（但反引号中引用 `#skip-verify` 不放行）
    const convSkip = 'c-live-skip';
    const skipPath = env.writeTranscript(convSkip, [
      { step_index: 0, type: 'USER_INPUT', content: '改一下' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\calc.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convSkip,
      transcriptPath: skipPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '快速改一下 #skip-verify'
    }, { ...env, now }), {});

    const quotedSkip = dispatchHookEvent('Stop', {
      conversationId: convSkip,
      transcriptPath: skipPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '排查 `#skip-verify` 文档说明'
    }, { ...env, now });
    assert.equal(quotedSkip.decision, 'continue', '行内代码引用 #skip-verify 不应误放行');

    // 7. 豁免：子会话、定时自动化、运行中 Swarm worker、仅改文档、低配额收尾
    const convChild = 'c-live-child';
    env.addChild(convChild, 'impl-1', 'c-parent', 0, 'CASCADE_RUN_STATUS_IDLE');
    const childPath = env.writeTranscript(convChild, [
      { step_index: 0, type: 'USER_INPUT', content: '写模块' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\mod.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convChild,
      transcriptPath: childPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '写模块'
    }, { ...env, now }), {}, 'Swarm worker 子会话必须豁免');

    const convAuto = 'c-live-auto';
    const autoPath = env.writeTranscript(convAuto, [
      { step_index: 0, type: 'USER_INPUT', content: '定时巡检' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\cron.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convAuto,
      transcriptPath: autoPath,
      isAutomation: true,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '定时巡检'
    }, { ...env, now }), {}, '定时自动化会话必须豁免');

    const convDoc = 'c-live-doc';
    const docPath = env.writeTranscript(convDoc, [
      { step_index: 0, type: 'USER_INPUT', content: '更新 README' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\README.md' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convDoc,
      transcriptPath: docPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '更新 README'
    }, { ...env, now }), {}, '纯文档改动直接放行');

    // 8. 优先级：Swarm 未审查门禁应先于实机验证门禁触发；有运行中 Swarm worker 时两者均避让
    const convSwarmWait = 'c-live-swarm-wait';
    env.addChild('w-running-1', 'impl-run', convSwarmWait, 0, 'CASCADE_RUN_STATUS_RUNNING');
    const swarmWaitPath = env.writeTranscript(convSwarmWait, [
      { step_index: 0, type: 'USER_INPUT', content: '/swarm 实现功能' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\contract.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convSwarmWait,
      transcriptPath: swarmWaitPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 实现功能'
    }, { ...env, now }), {}, '存在运行中非 monitor Swarm worker 时必须避让');

    const convSwarm = 'c-live-swarm-prio';
    env.addChild('w-done-1', 'impl-1', convSwarm, 0, 'CASCADE_RUN_STATUS_IDLE');
    const swarmPath = env.writeTranscript(convSwarm, [
      { step_index: 0, type: 'USER_INPUT', content: '/swarm 实现功能' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\contract.mjs' }) }]
      }
    ]);
    const swarmStop = dispatchHookEvent('Stop', {
      conversationId: convSwarm,
      transcriptPath: swarmPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '/swarm 实现功能'
    }, { ...env, now });
    assert.equal(swarmStop.decision, 'continue');
    assert.match(swarmStop.reason, /天工审改闭环门禁/, 'Swarm 审改门禁应先于实机验证门禁触发');

    // 9. 低配额收尾态下直接放行不强拉续跑
    env.setQuota({ fiveHourPct: 2.0, weeklyPct: 80, now });
    const convLowQ = 'c-live-low-quota';
    const lowQPath = env.writeTranscript(convLowQ, [
      { step_index: 0, type: 'USER_INPUT', content: '改代码' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\src\\hotfix.mjs' }) }]
      }
    ]);
    assert.deepEqual(dispatchHookEvent('Stop', {
      conversationId: convLowQ,
      transcriptPath: lowQPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '改代码'
    }, { ...env, now }), {}, '低配额收尾态下实机验证门禁应避让');
  } finally {
    env.cleanup();
  }
});

test('settings: liveVerification 配置默认值、消毒与持久化读写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-live-settings-'));
  try {
    const def = cloneDefaults();
    assert.equal(def.modules.quotaGuard.liveVerification.enabled, true);
    assert.equal(def.modules.quotaGuard.liveVerification.stopGateEnabled, true);

    const sanitized = sanitizeSettings({
      modules: {
        quotaGuard: {
          liveVerification: {
            enabled: 'invalid',
            stopGateEnabled: false
          }
        }
      }
    });
    assert.equal(sanitized.modules.quotaGuard.liveVerification.enabled, true);
    assert.equal(sanitized.modules.quotaGuard.liveVerification.stopGateEnabled, false);

    saveSettings({
      modules: {
        quotaGuard: {
          liveVerification: {
            enabled: false,
            stopGateEnabled: false
          }
        }
      }
    }, { dataDir: dir });

    const reloaded = loadSettings({ dataDir: dir });
    assert.equal(reloaded.modules.quotaGuard.liveVerification.enabled, false);
    assert.equal(reloaded.modules.quotaGuard.liveVerification.stopGateEnabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isScratchOrTempPath 与 classifyShellCommand 四档分类：封堵 PowerShell 误放行与临时替身绕过', () => {
  // 临时/脑区路径识别
  assert.equal(isScratchOrTempPath('C:/Users/demo/.gemini/antigravity/brain/abc/scratch/verify-flow/VerifyFlow.csproj'), true);
  assert.equal(isScratchOrTempPath('C:\\Users\\demo\\AppData\\Local\\Temp\\verify.mjs'), true);
  assert.equal(isScratchOrTempPath('/tmp/probe.py'), true);
  assert.equal(isScratchOrTempPath('/var/folders/aa/bb/T/check.sh'), true);
  assert.equal(isScratchOrTempPath('$env:TEMP/harness.ps1'), true);
  assert.equal(isScratchOrTempPath('%TEMP%\\mock.exe'), true);
  assert.equal(isScratchOrTempPath('d:/proj/src/templates/template.mjs'), false);
  assert.equal(isScratchOrTempPath('d:/proj/src/tmp_utils/calc.mjs'), false);
  assert.equal(isScratchOrTempPath('d:/proj/RCS/bin/Release/net8.0/publish/RCS.exe'), false);

  // PowerShell 只读查询、管道格式化、进程清理与退出码检查 -> ignored（严禁误判为 live）
  assert.equal(
    classifyShellCommand(
      'Get-Item "d:\\proj\\RCS\\publish\\RCS.exe","d:\\proj\\WCS\\publish\\WCS.Service.dll" | Select-Object FullName,Length,LastWriteTime | Format-Table -AutoSize'
    ),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('Get-Process -Name "WCS.Service" -ErrorAction SilentlyContinue | Stop-Process -Force'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('Test-NetConnection -ComputerName 127.0.0.1 -Port 7001 -InformationLevel Quiet'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike "127.*" } | Select-Object IPAddress'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('git -C "d:/proj" checkout -- Worker.cs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git -C "d:/proj" status'),
    'ignored'
  );
  assert.equal(
    classifyShellCommand('$deadline = (Get-Date).AddSeconds(20); while ((Get-Date) -lt $deadline) { Start-Sleep 1 }'),
    'ignored'
  );

  // 临时/脑区目录自写验证脚手架或临时二进制 -> secondary（即使名称含 smoke/e2e 也不得误升格为 live）
  assert.equal(
    classifyShellCommand('dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify-flow/VerifyFlow.csproj" -c Release'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/e2e-smoke/SmokeTest.csproj"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('node "C:/Users/demo/AppData/Local/Temp/verify_mock.mjs"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('python "/tmp/integration_stub.py"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('pwsh -NoProfile -File "C:/Users/demo/AppData/Local/Temp/check.ps1"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('Set-Location "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify"; .\\VerifyFlow.exe'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('Start-Process -FilePath "C:/Users/demo/AppData/Local/Temp/mock-runner.exe"'),
    'secondary'
  );
  assert.equal(
    classifyShellCommand('pwsh -NoProfile -Command "dotnet run --project \'C:/Users/demo/AppData/Local/Temp/Test.csproj\'"'),
    'secondary'
  );

  // 项目真实入口（哪怕读取临时目录数据文件，或处于控制流块内）-> live 零误伤
  assert.equal(
    classifyShellCommand('node dist/cli.mjs --input "C:/Users/demo/AppData/Local/Temp/sample.json"'),
    'live'
  );
  assert.equal(
    classifyShellCommand('python src/main.py --data "/tmp/real_input.csv"'),
    'live'
  );
  assert.equal(
    classifyShellCommand('dotnet run --project src/App -- --cfg "C:/Users/demo/AppData/Local/Temp/cfg.json"'),
    'live'
  );
  assert.equal(
    classifyShellCommand('Set-Location "d:\\proj\\WCS\\publish"; .\\WCS.Service.exe'),
    'live'
  );
  assert.equal(
    classifyShellCommand('Set-Location "C:/Users/demo/AppData/Local/Temp"; curl -s http://127.0.0.1:7001/health'),
    'live'
  );
  assert.equal(
    classifyShellCommand('if (Test-Path dist/app.mjs) { node dist/app.mjs --probe }'),
    'live'
  );
  assert.equal(
    classifyShellCommand('Start-Process -FilePath ".\\RCS.exe"'),
    'live'
  );
});

test('Stop 实机验证门禁回归：仅跑临时目录替身程序与查产物时间戳须拦截并要求重点风险披露；启动真实发布进程后放行', () => {
  const env = createStopTestEnv();
  const now = 1_796_300_000_000;
  try {
    env.setQuota({ fiveHourPct: 85, weeklyPct: 90, now });

    // 复现真实翻车场景（第 1 轮）：改完核心源码后仅跑了 dotnet build + scratch 临时验证项目 + dotnet publish + Get-Item | Select-Object
    const convId = 'c-secondary-regression';
    const round1Path = env.writeTranscript(convId, [
      { step_index: 100, type: 'USER_INPUT', content: '全部修改，最后给我发布后的本地地址' },
      {
        step_index: 120,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\WCS\\Services\\RcsStationPlacementCheckService.cs' }) },
          { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\RCS\\Services\\Core\\TaskManager.cs' }) }
        ]
      },
      {
        step_index: 129,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_run_checks',
            args: encodedArgs({
              commands: [
                { command: 'dotnet build "d:/proj/RCS/RCS.sln" -c Release' },
                { command: 'dotnet build "d:/proj/WCS/WCS.sln" -c Release' }
              ]
            })
          }
        ]
      },
      {
        step_index: 131,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify-flow/VerifyFlow.csproj" -c Release'
            })
          }
        ]
      },
      {
        step_index: 136,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_run_checks',
            args: encodedArgs({
              commands: [
                { command: 'dotnet publish "d:/proj/RCS/RCS/RCS.csproj" -c Release' },
                { command: 'dotnet publish "d:/proj/WCS/WCS.Service/WCS.Service.csproj" -c Release' }
              ]
            })
          }
        ]
      },
      {
        step_index: 141,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'Get-Item "d:\\proj\\RCS\\publish\\RCS.exe","d:\\proj\\WCS\\publish\\WCS.Service.dll" | Select-Object FullName,Length,LastWriteTime | Format-Table -AutoSize'
            })
          }
        ]
      }
    ]);

    const stopRound1 = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: round1Path,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '全部修改，最后给我发布后的本地地址'
    }, { ...env, now });

    assert.equal(stopRound1.decision, 'continue', '仅跑临时替身脚手架 + Get-Item 查时间戳必须拦截 1 次');
    assert.match(stopRound1.reason, /临时\/脑区目录的自写次级验证程序/);
    assert.match(stopRound1.reason, /VerifyFlow\.csproj/);
    assert.match(stopRound1.reason, /降级验证与高危风险说明/);
    assert.match(stopRound1.reason, /ORM\/SQL 表达式翻译/);

    const events = readEvents({ dataDir: env.dataDir });
    assert.ok(
      events.some((e) => e.rule === 'stop_require_live_verification' && /临时次级验证脚手架/.test(e.reason)),
      '审计日志应明确记录命中了次级验证兜底'
    );

    // 同一批改动去重：补充完高危风险说明后再次 Stop 直接放行
    const stopRound1Again = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: round1Path,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '全部修改，最后给我发布后的本地地址'
    }, { ...env, now });
    assert.deepEqual(stopRound1Again, {});

    // 复现真机实测场景（第 2 轮）：修完 Bug 后重启真实发布版 WCS.Service.exe，再跑驱动脚本与清理进程 -> 直接放行
    const round2Path = env.writeTranscript(convId, [
      { step_index: 153, type: 'USER_INPUT', content: '我都在 docker 开起来了，你自己测试吧' },
      {
        step_index: 201,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: encodedArgs({ Path: 'd:\\proj\\WCS\\Services\\RcsStationPlacementCheckService.cs' }) }
        ]
      },
      {
        step_index: 207,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'Get-Process -Name "WCS.Service" -ErrorAction SilentlyContinue | Stop-Process -Force; Set-Location "d:\\proj\\WCS"; dotnet publish WCS.Service/WCS.Service.csproj -c Release; Set-Location "d:\\proj\\WCS\\publish"; .\\WCS.Service.exe'
            })
          }
        ]
      },
      {
        step_index: 209,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'dotnet run --project "C:/Users/demo/.gemini/antigravity/brain/conv1/scratch/verify-flow/VerifyFlow.csproj" -c Release'
            })
          }
        ]
      },
      {
        step_index: 222,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'run_command',
            args: encodedArgs({
              CommandLine: 'Get-Process -Name "RCS","WCS.Service" -ErrorAction SilentlyContinue | Stop-Process -Force'
            })
          }
        ]
      }
    ]);

    const stopRound2 = dispatchHookEvent('Stop', {
      conversationId: convId,
      transcriptPath: round2Path,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '我都在 docker 开起来了，你自己测试吧'
    }, { ...env, now });
    assert.deepEqual(stopRound2, {}, '已真实启动发布版 WCS.Service.exe 并联调通过后应直接放行');
  } finally {
    env.cleanup();
  }
});
