/**
 * 天工（TianGong）演进采集降噪、跨工作区校准守卫与兜底去重回归测试
 * 覆盖：
 * 1) blueprint-cli check-acceptance 常规预检缺证返回过滤（采集源头 + R1 存量兜底），严禁误吞串联命令/用法错/归属错/崩溃
 * 2) UI Craft 意图识别排除游戏 MOD / 汉化词条误唤醒（且不误杀 Web 本地化 UI 与游戏 HUD），R2 按跨工作区采纳率抑制误关全局开关
 * 3) cleanUserInputText O(N) 线性过滤 <talker_agent_context>（防反引号误截断与无 > 退化），语义/全局提炼导入后 Fail-Closed 清理已覆盖 correction_fallback
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { isBlueprintCheckAcceptancePreflight } from '../src/core/error-fingerprint.mjs';
import {
  collectFrictionSignalsOnce,
  extractTranscriptFrictionSignals
} from '../src/core/friction-collector.mjs';
import {
  formatDeterministicMiningSummary,
  runDeterministicMining,
  shouldSuppressGlobalCalibrationByAdoption
} from '../src/core/evolution-engine.mjs';
import {
  attachEvolutionRun,
  importEvolutionReport,
  startEvolutionRun
} from '../src/core/evolution-reports.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import {
  createInboxProposal,
  insertFrictionSignals,
  listInboxProposals,
  openEvolutionDb
} from '../src/core/evolution-store.mjs';
import { buildCorrectionProposal, cleanUserInputText, detectCorrections } from '../src/core/memory-intent.mjs';
import { hasFrontendUiIntent } from '../src/modules/quota-guard/on-demand-inject.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConversationSummariesDb(appDataDir, rows) {
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        killed NUMERIC NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT '',
        last_modified_time DATETIME NOT NULL DEFAULT '',
        workspaces TEXT NOT NULL DEFAULT '[]'
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries(conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, workspaces)
      VALUES (?, ?, ?, 0, 'IDLE', ?, ?)
    `);
    for (const r of rows) {
      ins.run(r.id, r.name || 'demo', r.parent || '', r.modified || new Date().toISOString(), JSON.stringify(r.workspaces || []));
    }
  } finally {
    db.close();
  }
}

// =============================================================================
// 1. blueprint-cli check-acceptance 常规预检噪声过滤
// =============================================================================

test('isBlueprintCheckAcceptancePreflight: 精准识别单条常规预检缺证，严禁误吞串联命令/用法错/归属错/崩溃', () => {
  const baseCmd = 'node "dist/blueprint-cli.mjs" check-acceptance --workspace "demo" --slice P1-S4 --compact';

  // 正例：常规 --compact 必读清单 / 缺独立终审 / JSON EVIDENCE_INCOMPLETE
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      'Command exited with code 1.\nCommand output:\n- P1-S4 完整初审及全新独立终审：src/a.cs\n当前快照：abcd1234ef56\n必读：src/a.cs\n! 缺少全新独立终审\ntg-done cli=blueprint cmd=check-acceptance ok=false exit=1 outcome=error code=EVIDENCE_INCOMPLETE',
      { exitCode: 1 }
    ),
    true
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      'node "dist/blueprint-cli.mjs" check-acceptance --workspace "demo" --phase P2 --scope local',
      'Command output:\n{ "command": "check-acceptance", "scope": "local", "ok": false, "code": "EVIDENCE_INCOMPLETE", "message": "独立审查覆盖或实际模型档位不足", "exitCode": 1, "outcome": "error" }',
      { exitCode: 1 }
    ),
    true
  );

  // 截断无上下文的裸 "outcome": "error" } 与 exit=2 参数错绝不误吞
  assert.equal(
    isBlueprintCheckAcceptancePreflight(baseCmd, '"outcome": "error" }'),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(baseCmd, 'code=EVIDENCE_INCOMPLETE', { exitCode: 2 }),
    false
  );

  // 反例：串联/管道/多行命令即使输出含 必读： 或 EVIDENCE_INCOMPLETE 也绝不过滤（防误吞同条命令后续构建/测试失败）
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      `${baseCmd}; dotnet build`,
      '必读：src/a.cs\nerror CS1002: ; expected\nBuild FAILED.',
      { exitCode: 1 }
    ),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      `${baseCmd} && npm test`,
      '必读：src/a.cs\nAssertionError: expected 1 to equal 2',
      { exitCode: 1 }
    ),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      `${baseCmd}\nnode scripts/other.mjs`,
      '必读：src/a.cs\nEADDRINUSE',
      { exitCode: 1 }
    ),
    false
  );

  // 反例：参数错误 exit=2 / INVALID_USAGE 绝不过滤
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      'tg-done cli=blueprint cmd=check-acceptance ok=false exit=2 outcome=error code=INVALID_USAGE',
      { exitCode: 2 }
    ),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      '! 请指定已批准工程中待复核的 --slice，不能与 --scope 混用\ntg-done cli=blueprint cmd=check-acceptance ok=false exit=2 outcome=error code=INVALID_USAGE',
      { exitCode: 1 }
    ),
    false
  );

  // 反例：宿主会话/工作区不一致、BLUEPRINT_OWNER_MISMATCH 绝不过滤
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      '{ "command": "check-acceptance", "ok": false, "code": "EVIDENCE_INCOMPLETE", "message": "宿主会话、项目或工作区不一致" }',
      { exitCode: 1 }
    ),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(baseCmd, 'code=BLUEPRINT_OWNER_MISMATCH', { exitCode: 1 }),
    false
  );

  // 反例：fast_run_checks 批量包裹报错（含缺 Checks 头仅剩 ## [FAIL]）绝不过滤
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      'Checks: 1/3 passed, 2 failed (wall: 155ms)\n## [FAIL (exit 1)] check-p1-s2\n必读：src/a.cs',
      { exitCode: 1 }
    ),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      '## [FAIL (exit 1)] check-p1-s2\n必读：src/a.cs',
      { exitCode: 1 }
    ),
    false
  );

  // 反例：运行时崩溃或非 check-acceptance 命令绝不过滤
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      baseCmd,
      'TypeError: Cannot read properties of undefined\n    at file:///repo/dist/blueprint-cli.mjs:10:1',
      { exitCode: 1 }
    ),
    false
  );
  assert.equal(
    isBlueprintCheckAcceptancePreflight(
      'node "dist/blueprint-cli.mjs" advance --workspace "demo" --slice P1-S4 --status pending',
      'code=RECONCILE_REQUIRED',
      { exitCode: 1 }
    ),
    false
  );
});

test('friction-collector: check-acceptance 常规预检不计 cmd_fail/cmd_fail_then_fix，但参数错 exit=2 与串联失败正常记录', (t) => {
  const dataDir = makeTempDir(t, 'tg-fc-preflight-data-');
  const appDataDir = makeTempDir(t, 'tg-fc-preflight-app-');
  const wsRoot = makeTempDir(t, 'tg-fc-preflight-ws-');
  const now = Date.now();
  const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1';

  writeConversationSummariesDb(appDataDir, [
    { id: convId, modified: new Date(now).toISOString(), workspaces: [{ path: wsRoot }] }
  ]);

  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const entries = [
    // 1) 常规预检 exit=1（应被过滤，不产生 cmd_fail 也不产生后续 cmd_fail_then_fix）
    {
      type: 'PLANNER_RESPONSE',
      ts: now - 6000,
      tool_calls: [{ id: 'c1', name: 'run_command', args: { CommandLine: 'node "dist/blueprint-cli.mjs" check-acceptance --workspace "demo" --slice P1-S1 --compact' } }]
    },
    {
      type: 'GENERIC',
      ts: now - 5000,
      tool_call_id: 'c1',
      content: 'Command exited with code 1.\n\nCommand output:\n- P1-S1 完整初审及全新独立终审：src/a.cs\n当前快照：1234567890ab\n必读：src/a.cs\n! 缺少全新独立终审\ntg-done cli=blueprint cmd=check-acceptance ok=false exit=1 outcome=error code=EVIDENCE_INCOMPLETE'
    },
    // 2) 后续 grant-repair 成功，不得与被过滤预检配对
    {
      type: 'PLANNER_RESPONSE',
      ts: now - 4000,
      tool_calls: [{ id: 'c2', name: 'run_command', args: { CommandLine: 'node "dist/blueprint-cli.mjs" grant-repair --workspace "demo" --slice P1-S1 --member fixer --compact' } }]
    },
    {
      type: 'GENERIC',
      ts: now - 3500,
      tool_call_id: 'c2',
      content: 'Command exited with code 0.\n\nCommand output:\ntg-done cli=blueprint cmd=grant-repair ok=true exit=0 outcome=ok'
    },
    // 3) 真实参数错误 exit=2（必须保留采集为 cmd_fail，且后续成功时 payload 带 exitCode=2）
    {
      type: 'PLANNER_RESPONSE',
      ts: now - 3000,
      tool_calls: [{ id: 'c3', name: 'run_command', args: { CommandLine: 'node "dist/blueprint-cli.mjs" check-acceptance --workspace "demo" --slice P1-S1 --scope local' } }]
    },
    {
      type: 'GENERIC',
      ts: now - 2500,
      tool_call_id: 'c3',
      content: 'Command exited with code 2.\n\nCommand output:\n! 请指定已批准工程中待复核的 --slice，不能与 --scope 混用\ntg-done cli=blueprint cmd=check-acceptance ok=false exit=2 outcome=error code=INVALID_USAGE'
    },
    // 4) 串联命令中后续命令失败（必须保留，严禁因前半段 check-acceptance 必读输出被吞）
    {
      type: 'PLANNER_RESPONSE',
      ts: now - 2000,
      tool_calls: [{ id: 'c4', name: 'run_command', args: { CommandLine: 'node "dist/blueprint-cli.mjs" check-acceptance --workspace "demo" --slice P1-S1 --compact; npm test' } }]
    },
    {
      type: 'GENERIC',
      ts: now - 1000,
      tool_call_id: 'c4',
      content: 'Command exited with code 1.\n\nCommand output:\n必读：src/a.cs\nAssertionError: test failed'
    }
  ];
  writeFileSync(join(logsDir, 'transcript.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  const res = collectFrictionSignalsOnce({ dataDir, appDataDir, now });
  assert.equal(res.skipped, false);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db.prepare("SELECT signal_type, payload_json FROM friction_signals WHERE signal_type IN ('cmd_fail', 'cmd_fail_then_fix') ORDER BY id").all();
    assert.equal(rows.length, 2, '应仅保留 exit=2 参数错与串联命令失败，常规预检不得入库也不得配对');
    assert.equal(rows[0].signal_type, 'cmd_fail');
    assert.equal(JSON.parse(rows[0].payload_json).exitCode, 2);
    assert.equal(rows[1].signal_type, 'cmd_fail');
    assert.match(JSON.parse(rows[1].payload_json).errorSummary, /AssertionError/);
  } finally {
    db?.close();
  }
});

test('evolution-engine: 废除 R1 机械命令避坑提案，cmd_fail_then_fix 留作 /evolve 语义修复证据', (t) => {
  const dataDir = makeTempDir(t, 'tg-r1-removed-');
  const wsHash = workspaceHash(dataDir);
  const now = Date.now();
  const cmd = 'node "dist/blueprint-cli.mjs" check-acceptance --workspace "demo" --slice P3-S2 --compact';

  insertFrictionSignals([
    {
      uid: 'pf-1',
      ts: now - 4000,
      workspaceHash: wsHash,
      conversationId: 'conv-a',
      signalType: 'cmd_fail_then_fix',
      target: `${cmd} | 必读：src/errors.ts`,
      fingerprint: '5c2648fac919b13a',
      payload: { exitCode: 1, failedCommand: cmd, successCommand: 'node "dist/blueprint-cli.mjs" grant-repair --slice P3-S2', errorSummary: '必读：src/errors.ts' }
    },
    {
      uid: 'pf-2',
      ts: now - 3000,
      workspaceHash: wsHash,
      conversationId: 'conv-b',
      signalType: 'cmd_fail_then_fix',
      target: `${cmd} | code=EVIDENCE_INCOMPLETE`,
      fingerprint: '5c2648fac919b13a',
      payload: { exitCode: 1, failedCommand: cmd, successCommand: 'node "dist/blueprint-cli.mjs" grant-repair --slice P3-S2', errorSummary: 'tg-done cli=blueprint cmd=check-acceptance ok=false exit=1 outcome=error code=EVIDENCE_INCOMPLETE' }
    },
    {
      uid: 'pf-3',
      ts: now - 2000,
      workspaceHash: wsHash,
      conversationId: 'conv-c',
      signalType: 'cmd_fail_then_fix',
      target: 'npm test | Missing build output',
      fingerprint: '1111222233334444',
      payload: { exitCode: 1, failedCommand: 'npm test', successCommand: 'npm run build && npm test', errorSummary: 'Missing build output' }
    }
  ], { dataDir, now });

  const res = runDeterministicMining({ dataDir, now, skipIfLocked: false });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal('r1' in res, false, '确定性挖掘不再包含已废除的 R1 字段');
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 0);
});

// =============================================================================
// 2. UI Craft 意图识别防非前端汉化误唤醒 + R2 跨工作区采纳率守卫
// =============================================================================

test('hasFrontendUiIntent: 排除游戏 MOD/汉化词条误唤醒，不误杀 Web 本地化 UI、反引号框架词与游戏 HUD', () => {
  // 反例：纯非前端游戏 MOD / 汉化 / 文本词条处理不应误唤醒
  assert.equal(hasFrontendUiIntent('帮我翻译 18,470 条游戏 MOD 的 UI 词条'), false);
  assert.equal(hasFrontendUiIntent('优化 Flightline 汉化补丁里的游戏界面文本'), false);
  assert.equal(hasFrontendUiIntent('批量校对 mod.json 中的本地化 UI 词条和语言包'), false);
  assert.equal(hasFrontendUiIntent('完善创意工坊汉化词典里的界面词条译文'), false);

  // 正例：Web 本地化管理台 / 表格表单交互 / 反引号前端框架词 / 游戏 HUD 均应正常唤醒
  assert.equal(hasFrontendUiIntent('帮我给 React 页面加一个多语言切换弹窗组件'), true);
  assert.equal(hasFrontendUiIntent('重构 src/views/SettingsModal.vue 里的汉化词条布局'), true);
  assert.equal(hasFrontendUiIntent('帮我优化 Web 应用的本地化词条切换菜单交互和手感'), true);
  assert.equal(hasFrontendUiIntent('优化管理台 i18n 翻译词条表格与筛选表单'), true);
  assert.equal(hasFrontendUiIntent('帮我给游戏的中文汉化补丁重做 HUD 血条交互和动画'), true);
  assert.equal(hasFrontendUiIntent('优化 `Vue` 控制台的本地化词条表格'), true);
  assert.equal(hasFrontendUiIntent('帮我修复 `UI 词条` 列的按钮对齐和表格交互'), true);
  assert.equal(hasFrontendUiIntent('帮我重构控制台弹窗布局'), true);
  assert.equal(hasFrontendUiIntent('帮我给游戏做一个局内血条 HUD 界面'), true);
});

test('R2 跨工作区采纳率守卫：覆盖多工作区抑制、30 天过期、空工作区隔离、sculta3d 归一化与摘要提示', (t) => {
  const dataDir = makeTempDir(t, 'tg-r2-adoption-');
  const now = Date.now();
  const wsFrontend = '1111111111111111';
  const wsMod = '2222222222222222';
  const wsScultaGood = '3333333333333333';
  const wsScultaNoise = '4444444444444444';

  // 1) 前端工作区 10 edited + 1 no_edit（90.9%）；Sculta 另一工作区 6 edited（用 sculta3d 别名）
  const historyRows = [];
  for (let i = 0; i < 10; i++) {
    historyRows.push({
      uid: `fe-ed-${i}`,
      ts: now - (i + 2) * 3600 * 1000,
      workspaceHash: wsFrontend,
      conversationId: `fe-c-${i}`,
      signalType: 'inject_outcome',
      target: 'ui_craft',
      fingerprint: 'edited',
      payload: { channel: 'ui_craft', outcome: 'edited' }
    });
  }
  historyRows.push({
    uid: 'fe-no-0',
    ts: now - 3600 * 1000,
    workspaceHash: wsFrontend,
    conversationId: 'fe-c-no',
    signalType: 'inject_outcome',
    target: 'ui_craft',
    fingerprint: 'no_edit',
    payload: { channel: 'ui_craft', outcome: 'no_edit' }
  });
  for (let i = 0; i < 6; i++) {
    historyRows.push({
      uid: `s3d-ed-${i}`,
      ts: now - (i + 2) * 3600 * 1000,
      workspaceHash: wsScultaGood,
      conversationId: `s3d-c-${i}`,
      signalType: 'inject_outcome',
      target: 'sculta3d',
      fingerprint: 'edited',
      payload: { channel: 'sculta3d', outcome: 'edited' }
    });
  }
  insertFrictionSignals(historyRows, { dataDir, now });
  const dbMark = openEvolutionDb({ dataDir });
  try {
    dbMark.prepare('UPDATE friction_signals SET processed = 1').run();
  } finally {
    dbMark.close();
  }

  // 非前端工作区爆发 6 条 ui_craft no_edit + 5 条 sculta_3d no_edit
  const noiseRows = [
    ...Array.from({ length: 6 }, (_, i) => ({
      uid: `mod-no-${i}`,
      ts: now - (i + 1) * 60_000,
      workspaceHash: wsMod,
      conversationId: `mod-c-${i}`,
      signalType: 'inject_outcome',
      target: 'ui_craft',
      fingerprint: 'no_edit',
      payload: { channel: 'ui_craft', outcome: 'no_edit' }
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      uid: `s3d-no-${i}`,
      ts: now - (i + 1) * 60_000,
      workspaceHash: wsScultaNoise,
      conversationId: `s3d-n-${i}`,
      signalType: 'inject_outcome',
      target: 'sculta_3d',
      fingerprint: 'no_edit',
      payload: { channel: 'sculta_3d', outcome: 'no_edit' }
    }))
  ];
  insertFrictionSignals(noiseRows, { dataDir, now });

  const res = runDeterministicMining({ dataDir, now, skipIfLocked: false });
  assert.equal(res.r2.proposalsCreated, 0);
  assert.equal(res.r2.suppressedByGlobalAdoption, 2);
  assert.equal(res.r2.consumedSignals, 11);
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 0);
  assert.match(formatDeterministicMiningSummary({ mining: res }), /2 组全局校准因跨工作区高采纳已抑制/);

  // 2) 纯函数严格边界：空 workspace_hash='' 不计入 otherEdited；otherEdited=4 不抑制；otherRate<0.6 不抑制；单区高采纳 >=0.7 抑制
  assert.equal(
    shouldSuppressGlobalCalibrationByAdoption({
      byWs: new Map([['', { edited: 5, noEdit: 0 }], [wsMod, { edited: 0, noEdit: 6 }]]),
      totalEdited: 5,
      totalNoEdit: 6
    }, wsMod).suppress,
    false,
    '未归属空工作区不应充当其他工作区高采纳证据'
  );
  assert.equal(
    shouldSuppressGlobalCalibrationByAdoption({
      byWs: new Map([[wsFrontend, { edited: 4, noEdit: 0 }], [wsMod, { edited: 0, noEdit: 5 }]]),
      totalEdited: 4,
      totalNoEdit: 5
    }, wsMod).suppress,
    false
  );
  assert.equal(
    shouldSuppressGlobalCalibrationByAdoption({
      byWs: new Map([[wsFrontend, { edited: 5, noEdit: 4 }], [wsMod, { edited: 0, noEdit: 5 }]]),
      totalEdited: 5,
      totalNoEdit: 9
    }, wsMod).suppress,
    false
  );
  assert.equal(
    shouldSuppressGlobalCalibrationByAdoption({
      byWs: new Map([[wsFrontend, { edited: 14, noEdit: 5 }]]),
      totalEdited: 14,
      totalNoEdit: 5
    }, wsFrontend).suppress,
    true
  );

  // 3) 超过 30 天窗口的历史高采纳已过期，不再抑制新提案
  const expiredDataDir = makeTempDir(t, 'tg-r2-expired-');
  const oldTs = now - 35 * 24 * 3600 * 1000;
  insertFrictionSignals(
    Array.from({ length: 8 }, (_, i) => ({
      uid: `old-ed-${i}`,
      ts: oldTs + i * 1000,
      workspaceHash: wsFrontend,
      conversationId: `old-c-${i}`,
      signalType: 'inject_outcome',
      target: 'ui_craft',
      fingerprint: 'edited',
      payload: { channel: 'ui_craft', outcome: 'edited' }
    })),
    { dataDir: expiredDataDir, now: oldTs }
  );
  const dbOld = openEvolutionDb({ dataDir: expiredDataDir });
  try {
    dbOld.prepare('UPDATE friction_signals SET processed = 1').run();
  } finally {
    dbOld.close();
  }
  insertFrictionSignals(
    Array.from({ length: 5 }, (_, i) => ({
      uid: `fresh-no-${i}`,
      ts: now - (i + 1) * 60_000,
      workspaceHash: wsMod,
      conversationId: `fresh-c-${i}`,
      signalType: 'inject_outcome',
      target: 'ui_craft',
      fingerprint: 'no_edit',
      payload: { channel: 'ui_craft', outcome: 'no_edit' }
    })),
    { dataDir: expiredDataDir, now }
  );
  const expiredRes = runDeterministicMining({ dataDir: expiredDataDir, now, skipIfLocked: false });
  assert.equal(expiredRes.r2.suppressedByGlobalAdoption, 0);
  assert.equal(expiredRes.r2.proposalsCreated, 1);
});

// =============================================================================
// 3. <talker_agent_context> 线性过滤 + 语义/全局提炼导入 Fail-Closed 清理 correction_fallback
// =============================================================================

test('cleanUserInputText: O(N) 线性剥离 <talker_agent_context>，保护反引号内任意位置标签且无 > 不退化', () => {
  const voiceOnly = '<talker_agent_context> [2026-12-19T19:38:21-08:00] user: "不是不是不是，我不是这个意思，你有问题。" </talker_agent_context>';
  assert.equal(cleanUserInputText(voiceOnly), '');
  assert.deepEqual(detectCorrections(cleanUserInputText(voiceOnly), { isFollowUp: true }), []);

  const voiceWithAttr = '<talker_agent_context mode="live"> [t] user: "不是这个意思" </talker_agent_context>\n<talker_agent_context>第二段</talker_agent_context>\n<USER_REQUEST>保留真正需求</USER_REQUEST>';
  assert.equal(cleanUserInputText(voiceWithAttr), '保留真正需求');

  const voiceUnclosed = '<talker_agent_context> [2026-12-19T19:38:21-08:00] user: "不是这个意思"';
  assert.equal(cleanUserInputText(voiceUnclosed), '');

  // 反引号内首位与非首位提及标签名均不得截断后续正文
  assert.equal(
    cleanUserInputText('请过滤 `<talker_agent_context>` 标签并保留这句话'),
    '请过滤 `<talker_agent_context>` 标签并保留这句话'
  );
  assert.equal(
    cleanUserInputText('请保留 `prefix <talker_agent_context>` 以及后续所有文字'),
    '请保留 `prefix <talker_agent_context>` 以及后续所有文字'
  );

  // 20,000 个缺少 >（及尾部带远距离 >）的畸形开标签必须线性完成，不触发 O(N^2) 回溯卡顿
  const startMs = Date.now();
  const malformed = '<ADDITIONAL_METADATA '.repeat(20_000);
  const cleanedMalformed = cleanUserInputText('前缀 ' + malformed);
  assert.ok(Date.now() - startMs < 500, '缺少 > 的重复伪标签必须在 500ms 内线性完成');
  assert.ok(cleanedMalformed.startsWith('前缀'));

  const startTrailingGtMs = Date.now();
  const cleanedTrailingGt = cleanUserInputText('前缀 ' + malformed + '>尾部');
  assert.ok(Date.now() - startTrailingGtMs < 500, '尾部带远距离 > 的重复伪标签同样必须在 500ms 内线性完成');
  assert.ok(cleanedTrailingGt.startsWith('前缀'));

  // 端到端 transcript 采集验证：含实时语音纠错对白时不产出 user_feedback 信号
  const sessionState = {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: '1111111111111111',
    pendingToolCalls: [],
    recentFailedCmds: [],
    fileEditCounts: {},
    failureCount: 0,
    userTurns: 1,
    lastAssistantSummary: '之前已答复。'
  };
  const extracted = extractTranscriptFrictionSignals(
    [
      { type: 'USER_INPUT', ts: Date.now() - 2000, content: voiceOnly },
      { type: 'PLANNER_RESPONSE', ts: Date.now() - 1000, content: '已收到。' }
    ],
    sessionState,
    { conversationId: 'conv-voice-only', workspaceHash: '1111111111111111' }
  );
  assert.equal(extracted.filter(s => s.signalType === 'user_feedback').length, 0);
});

test('importEvolutionReport: 逐会话时间戳 Fail-Closed 清理兜底，防夹层新纠正/乱序回退/截断/空字段与 global discarded 误删', (t) => {
  const root = makeTempDir(t, 'tg-fallback-dedupe-');
  const dataDir = join(root, 'data');
  const workspace = join(root, 'repo');
  mkdirSync(dataDir);
  mkdirSync(workspace);
  const ws = workspaceHash(workspace);
  const now = Date.now();
  const t1 = now - 90_000;
  const t2 = now - 60_000;
  const t3 = now - 30_000;
  const ctx = { dataDir, appDataDir: join(root, 'host'), now };

  // 全部采用 CORRECTION_CATEGORIES 真实类别：
  // 1) misunderstood (conv-1 @ t1) -> semantic accepted -> 应清理
  // 2) revert_requested (conv-2 @ t1) -> semantic discarded -> 应清理
  // 3) still_wrong (conv-a @ t1 + conv-b @ t3 入快照，但兜底另合并 conv-a @ t2 夹层新纠正) -> 必须保留！
  // 4) missing_conclusion (conv-5 @ t1) -> semantic pending -> 必须保留！
  // 5) acted_before_answer (conv-6 @ t1) -> semantic merged -> 兜底若缺 conversationIds（手动注入异常数据）-> Fail-Closed 必须保留！
  // 6) hardcoded (conv-7 @ t1) -> semantic accepted -> 兜底已发生 conversationIdsTruncated (>50 会话) -> 必须保留！
  const sigs = [
    { uid: 'uf-1', ts: t1, workspaceHash: ws, conversationId: 'conv-1', signalType: 'user_feedback', target: 'misunderstood', payload: { category: 'misunderstood' } },
    { uid: 'uf-2', ts: t1, workspaceHash: ws, conversationId: 'conv-2', signalType: 'user_feedback', target: 'revert_requested', payload: { category: 'revert_requested' } },
    { uid: 'uf-3a', ts: t1, workspaceHash: ws, conversationId: 'conv-a', signalType: 'user_feedback', target: 'still_wrong', payload: { category: 'still_wrong' } },
    { uid: 'uf-3b', ts: t3, workspaceHash: ws, conversationId: 'conv-b', signalType: 'user_feedback', target: 'still_wrong', payload: { category: 'still_wrong' } },
    { uid: 'uf-4', ts: t1, workspaceHash: ws, conversationId: 'conv-5', signalType: 'user_feedback', target: 'missing_conclusion', payload: { category: 'missing_conclusion' } },
    { uid: 'uf-5', ts: t1, workspaceHash: ws, conversationId: 'conv-6', signalType: 'user_feedback', target: 'acted_before_answer', payload: { category: 'acted_before_answer' } },
    { uid: 'uf-6', ts: t1, workspaceHash: ws, conversationId: 'conv-7', signalType: 'user_feedback', target: 'hardcoded', payload: { category: 'hardcoded' } }
  ];
  assert.equal(insertFrictionSignals(sigs, ctx).inserted, 7);

  // 1) misunderstood & 2) revert_requested 正常单会话兜底
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-1', workspaceHash: ws, ts: t1, category: 'misunderstood', quote: '原话1' }), ctx);
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-2', workspaceHash: ws, ts: t1, category: 'revert_requested', quote: '原话2' }), ctx);

  // 3) still_wrong：乱序合入 conv-b @ t3 后再合入 conv-a @ t2（测试 lastAt 不回退且 conv-a 夹层新纠正 t2 > t1 不被 conv-b 的 t3 掩盖！）
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-b', workspaceHash: ws, ts: t3, category: 'still_wrong', quote: '原话b' }), ctx);
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-a', workspaceHash: ws, ts: t2, category: 'still_wrong', quote: '夹层新原话a' }), ctx);
  const stillWrongBefore = listInboxProposals({ ...ctx, status: 'pending' }).find(p => p.evidence?.category === 'still_wrong');
  assert.equal(stillWrongBefore.evidence.lastAt, t3, '乱序合入较早 ts 时 lastAt 必须单调取最大值不得回退');
  assert.equal(stillWrongBefore.evidence.sessionLastAt['conv-a'], t2);

  // 4) missing_conclusion：语义回合判 pending
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-5', workspaceHash: ws, ts: t1, category: 'missing_conclusion', quote: '原话5' }), ctx);

  // 5) acted_before_answer：异常空 conversationIds 兜底（Fail-Closed 绝不误删）
  createInboxProposal({
    targetKind: 'memory_private',
    workspaceHash: ws,
    title: '用户纠正：未答先做',
    rationale: '兜底测试',
    dedupeKey: `correction:${ws}:acted_before_answer`,
    evidence: { source: 'correction_fallback', category: 'acted_before_answer', conversationIds: [], lastAt: 0 },
    draftPayload: { title: '用户纠正：未答先做', guidance: '原话6', category: 'feedback', memoryType: 'feedback' }
  }, ctx);

  // 6) hardcoded：已发生 conversationIdsTruncated (>50 会话) 的兜底（Fail-Closed 绝不误删）
  createInboxProposal({
    targetKind: 'memory_private',
    workspaceHash: ws,
    title: '用户纠正：写死不够动态',
    rationale: '兜底测试',
    dedupeKey: `correction:${ws}:hardcoded`,
    evidence: { source: 'correction_fallback', category: 'hardcoded', conversationIds: ['conv-7'], conversationIdsTruncated: true, sessionLastAt: { 'conv-7': t1 }, lastAt: t1 },
    draftPayload: { title: '用户纠正：写死不够动态', guidance: '原话7', category: 'feedback', memoryType: 'feedback' }
  }, ctx);

  const topics = [
    { topicKey: 'user_feedback:misunderstood', workspaceHash: ws, signalIds: [1], allowedTargets: ['memory_private'], snapshot: { category: 'misunderstood' } },
    { topicKey: 'user_feedback:revert_requested', workspaceHash: ws, signalIds: [2], allowedTargets: ['memory_private'], snapshot: { category: 'revert_requested' } },
    { topicKey: 'user_feedback:still_wrong', workspaceHash: ws, signalIds: [3, 4], allowedTargets: ['memory_private'], snapshot: { category: 'still_wrong' } },
    { topicKey: 'user_feedback:missing_conclusion', workspaceHash: ws, signalIds: [5], allowedTargets: ['memory_private'], snapshot: { category: 'missing_conclusion' } },
    { topicKey: 'user_feedback:acted_before_answer', workspaceHash: ws, signalIds: [6], allowedTargets: ['memory_private'], snapshot: { category: 'acted_before_answer' } },
    { topicKey: 'user_feedback:hardcoded', workspaceHash: ws, signalIds: [7], allowedTargets: ['memory_private'], snapshot: { category: 'hardcoded' } }
  ];

  const runDir = join(getEvolveRunsRoot(ctx), 'round-dedupe-1');
  mkdirSync(runDir, { recursive: true });
  const { runId } = startEvolutionRun({ ...ctx, runDir, kind: 'semantic', workspaceHash: ws, topics });
  attachEvolutionRun({ ...ctx, runId, conversationId: 'strong-dedupe-1' });

  const file = join(runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({
    runId,
    decisions: [
      { topicKey: 'user_feedback:misunderstood', verdict: 'accepted', reason: '已结构化提炼', proposalIndexes: [0] },
      { topicKey: 'user_feedback:revert_requested', verdict: 'discarded', reason: '单次偶发误判' },
      { topicKey: 'user_feedback:still_wrong', verdict: 'accepted', reason: '提炼旧快照', proposalIndexes: [1] },
      { topicKey: 'user_feedback:missing_conclusion', verdict: 'pending', reason: '证据不足待判' },
      { topicKey: 'user_feedback:acted_before_answer', verdict: 'merged', reason: '并入规则A', proposalIndexes: [0] },
      { topicKey: 'user_feedback:hardcoded', verdict: 'accepted', reason: '提炼单会话', proposalIndexes: [2] }
    ],
    proposals: [
      { targetKind: 'memory_private', title: '正式结构化规则A', rationale: '明确纠正', draftPayload: { guidance: '按规则 A 执行。' } },
      { targetKind: 'memory_private', title: '正式结构化规则B', rationale: '明确纠正', draftPayload: { guidance: '按规则 B 执行。' } },
      { targetKind: 'memory_private', title: '正式结构化规则C', rationale: '明确纠正', draftPayload: { guidance: '按规则 C 执行。' } }
    ]
  }), 'utf8');

  const importRes = importEvolutionReport({ ...ctx, runId, file });
  assert.equal(importRes.ok, true, importRes.error);
  assert.equal(importRes.accepted, 3);

  const remainingFallbacks = listInboxProposals({ ...ctx, status: 'pending' })
    .filter(p => p.evidence?.source === 'correction_fallback')
    .map(p => p.evidence.category)
    .sort();
  assert.deepEqual(
    remainingFallbacks,
    ['acted_before_answer', 'hardcoded', 'missing_conclusion', 'still_wrong'],
    '夹层新纠正、pending、空字段、截断草稿必须全部保留，仅 misunderstood 与 revert_requested 被自动清理'
  );
  assert.equal(listInboxProposals({ ...ctx, status: 'rejected' }).length, 0);

  // 7) global 回合 discarded：严禁删除非空工作区项目级兜底，仅允许清理无工作区('')全局兜底
  const sigGlobal = [
    { uid: 'uf-g1', ts: t1, workspaceHash: ws, conversationId: 'conv-g1', signalType: 'user_feedback', target: 'ui_regression', payload: { category: 'ui_regression' } },
    { uid: 'uf-g2', ts: t1, workspaceHash: '', conversationId: 'conv-g2', signalType: 'user_feedback', target: 'ui_regression', payload: { category: 'ui_regression' } }
  ];
  assert.equal(insertFrictionSignals(sigGlobal, ctx).inserted, 2);
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-g1', workspaceHash: ws, ts: t1, category: 'ui_regression', quote: '项目级界面退化' }), ctx);
  createInboxProposal(buildCorrectionProposal({ conversationId: 'conv-g2', workspaceHash: '', ts: t1, category: 'ui_regression', quote: '全局界面退化' }), ctx);

  const gRunDir = join(getEvolveRunsRoot(ctx), 'round-global-discard');
  mkdirSync(gRunDir, { recursive: true });
  const gTopic = {
    topicKey: 'user_feedback:ui_regression',
    workspaceHash: '',
    signalIds: [8, 9],
    allowedTargets: ['memory_global'],
    snapshot: { category: 'ui_regression' }
  };
  const { runId: gRunId } = startEvolutionRun({ ...ctx, runDir: gRunDir, kind: 'global', workspaceHash: '', topics: [gTopic] });
  attachEvolutionRun({ ...ctx, runId: gRunId, conversationId: 'strong-global-1' });
  const gFile = join(gRunDir, 'proposals.json');
  writeFileSync(gFile, JSON.stringify({
    runId: gRunId,
    decisions: [{ topicKey: 'user_feedback:ui_regression', verdict: 'discarded', reason: '无跨项目共性，留待各项目自行裁决' }],
    proposals: []
  }), 'utf8');
  const gImport = importEvolutionReport({ ...ctx, runId: gRunId, file: gFile });
  assert.equal(gImport.ok, true, gImport.error);

  const uiRegFallbacks = listInboxProposals({ ...ctx, status: 'pending' })
    .filter(p => p.evidence?.source === 'correction_fallback' && p.evidence?.category === 'ui_regression');
  assert.equal(uiRegFallbacks.length, 1, 'global discarded 应只清无工作区全局兜底，必须保留项目级兜底');
  assert.equal(uiRegFallbacks[0].workspaceHash, ws);
});

test('recheckPendingFallbacks: 升级前遗留的不含 sessionLastAt 的历史 correction_fallback 仍可正常迁移到正确工作区', (t) => {
  const dataDir = makeTempDir(t, 'tg-legacy-fb-data-');
  const appDataDir = makeTempDir(t, 'tg-legacy-fb-app-');
  const wsRoot = makeTempDir(t, 'tg-legacy-fb-ws-');
  const now = Date.now();
  const ts = now - 60_000;
  const convId = 'bbbbbbbb-cccc-4ddd-8eee-fffffffffff1';
  const expectedWs = workspaceHash(wsRoot);

  // 写入带唯一工作区和 project_id 的会话摘要库（使用真机表结构 project_id + workspace_uris）
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT ''
      );
    `);
    const wsUri = `file:///${String(wsRoot).replace(/\\/g, '/').replace(/^\/+/, '')}`;
    sumDb.prepare(`
      INSERT INTO conversation_summaries(conversation_id, title, project_id, parent_conversation_id, agent_name, last_modified_time, workspace_uris)
      VALUES (?, 'demo', 'proj-1', '', 'demo', ?, ?)
    `).run(convId, new Date(now).toISOString(), wsUri);
  } finally {
    sumDb.close();
  }

  // 插入升级前格式的原始信号与不含 sessionLastAt 的全局兜底提案
  insertFrictionSignals([
    {
      uid: 'legacy-uf-1',
      ts,
      workspaceHash: '',
      conversationId: convId,
      signalType: 'user_feedback',
      target: 'misunderstood',
      payload: { category: 'misunderstood', quote: '不要猜测列名', contextSummary: '摘要', saved: false }
    }
  ], { dataDir, now });
  const legacyProposal = buildCorrectionProposal({
    conversationId: convId,
    workspaceHash: '',
    ts,
    category: 'misunderstood',
    quote: '不要猜测列名',
    contextSummary: '摘要'
  });
  delete legacyProposal.evidence.sessionLastAt;
  const created = createInboxProposal(legacyProposal, { dataDir, now });
  assert.ok(created.id);

  // 执行一次采集周期触发 recheckPendingFallbacks：应从全局('')迁移到 expectedWs 并补齐 sessionLastAt
  collectFrictionSignalsOnce({ dataDir, appDataDir, now });
  const migrated = listInboxProposals({ dataDir, status: 'pending' }).find(p => p.id === created.id);
  assert.ok(migrated);
  assert.equal(migrated.workspaceHash, expectedWs);
  assert.equal(migrated.targetKind, 'memory_private');
  assert.equal(migrated.evidence.sessionLastAt?.[convId], ts);
});
