import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function createUiCraftFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tg-ui-signal-b-'));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      killed NUMERIC NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '',
      last_modified_time DATETIME NOT NULL DEFAULT ''
    );
  `);
  sumDb.close();

  return {
    root,
    workspaceRoot,
    dataDir,
    appDataDir,
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, 'transcript.jsonl');
      writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      return filePath;
    },
    readPendingSignals() {
      const filePath = getPendingSignalsPath(dataDir);
      if (!existsSync(filePath)) return [];
      return readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('A2 UI Craft 信号 B 收紧: 纯只读前端审查零注入（含 read_file/view_file/read_files/fast_read_files）', () => {
  const env = createUiCraftFixture();
  const now = 1_798_000_000_000;
  try {
    const readOnlyCases = [
      ['c-ro-read-file', 'read_file', { Path: 'src/components/Panel.vue' }, '帮我看一下这个模块结构'],
      ['c-ro-view-file', 'view_file', { AbsolutePath: 'src/views/EditorModal.tsx' }, '检查一下逻辑'],
      ['c-ro-read-files', 'read_files', { paths: ['src/styles/app.css', 'src/App.tsx'] }, '核对一下代码'],
      ['c-ro-fast-read', 'fast_read_files', { files: ['src/pages/Home.svelte'] }, '继续核对'],
      ['c-ro-mcp-fast', 'call_mcp_tool', { ToolName: 'fast_read_files', Arguments: { paths: ['src/ui/app.ts'] } }, '查看结构']
    ];

    for (const [cid, toolName, args, prompt] of readOnlyCases) {
      env.writeTranscript(cid, [
        { type: 'USER_INPUT', step_index: 1, content: prompt },
        { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: toolName, args }] }
      ]);
      const res = dispatchHookEvent('PreInvocation', {
        conversationId: cid,
        workspacePaths: [env.workspaceRoot],
        invocationNum: 1,
        lastUserInput: prompt
      }, { ...env, now });
      assert.deepEqual(res, {}, `纯只读工具 ${toolName} 不得唤醒 UI Craft`);
      assert.equal(existsSync(join(env.dataDir, 'state', `${cid}.json`)), false);
    }

    assert.equal(existsSync(getPendingSignalsPath(env.dataDir)), false, '零注入时不得写 pending-signals.jsonl');
  } finally {
    env.cleanup();
  }
});

test('A2 UI Craft 信号 B 收紧: 前端写操作正常唤醒（edit_file/write_file/fast_apply_edits）', () => {
  const env = createUiCraftFixture();
  const now = 1_798_010_000_000;
  try {
    // 1. 先只读前端文件 -> 零注入；随后同轮出现 edit_file -> 正常唤醒
    const convEdit = 'c-write-edit';
    env.writeTranscript(convEdit, [
      { type: 'USER_INPUT', step_index: 1, content: '帮我接上昨天的模块' },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'src/views/Board.vue' } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convEdit,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '帮我接上昨天的模块'
    }, { ...env, now }), {});

    env.writeTranscript(convEdit, [
      { type: 'USER_INPUT', step_index: 1, content: '帮我接上昨天的模块' },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'read_file', args: { Path: 'src/views/Board.vue' } }] },
      { type: 'PLANNER_RESPONSE', step_index: 3, tool_calls: [{ name: 'edit_file', args: { Path: 'src/views/Board.vue' } }] }
    ]);
    const hitEdit = dispatchHookEvent('PreInvocation', {
      conversationId: convEdit,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 2,
      lastUserInput: '帮我接上昨天的模块'
    }, { ...env, now: now + 100 });
    assert.equal(hitEdit.injectSteps?.length, 1);
    assert.match(hitEdit.injectSteps[0].systemMessage.systemMessage, /前端文件轨迹/);
    assert.match(hitEdit.injectSteps[0].systemMessage.systemMessage, /skills\/ui-craft\/SKILL\.md/);

    // 2. fast_apply_edits dryRun=true 不算写操作；dryRun=false 正常唤醒
    const convBatch = 'c-write-batch';
    env.writeTranscript(convBatch, [
      { type: 'USER_INPUT', step_index: 1, content: '继续处理' },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'fast_apply_edits', args: { dryRun: true, edits: [{ path: 'src/App.tsx' }] } }] }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convBatch,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '继续处理'
    }, { ...env, now: now + 200 }), {});

    env.writeTranscript(convBatch, [
      { type: 'USER_INPUT', step_index: 1, content: '继续处理' },
      { type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ name: 'fast_apply_edits', args: { dryRun: false, edits: [{ path: 'src/App.tsx' }] } }] }
    ]);
    const hitBatch = dispatchHookEvent('PreInvocation', {
      conversationId: convBatch,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 2,
      lastUserInput: '继续处理'
    }, { ...env, now: now + 300 });
    assert.equal(hitBatch.injectSteps?.length, 1);
    assert.match(hitBatch.injectSteps[0].systemMessage.systemMessage, /前端文件轨迹/);
  } finally {
    env.cleanup();
  }
});

test('A2 压缩后重注规则: 非 command 纯只读/无显式信号不重注；command 会话压缩后无条件重注一次', () => {
  const env = createUiCraftFixture();
  const now = 1_798_020_000_000;
  try {
    // 1. 通过前端意图（signal='intent'）开启 -> 压缩后发中性“继续”或只读前端文件：不再重注
    const convIntent = 'c-compact-intent';
    const firstIntent = dispatchHookEvent('PreInvocation', {
      conversationId: convIntent,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '帮我重构控制台弹窗布局'
    }, { ...env, now });
    assert.equal(firstIntent.injectSteps?.length, 1);

    env.writeTranscript(convIntent, [
      { type: 'USER_INPUT', step_index: 1, content: '帮我重构控制台弹窗布局' },
      { type: 'CHECKPOINT', step_index: 2, content: '# compacted' },
      { type: 'USER_INPUT', step_index: 3, content: '继续检查代码' },
      { type: 'PLANNER_RESPONSE', step_index: 4, tool_calls: [{ name: 'read_file', args: { Path: 'src/views/Modal.tsx' } }] }
    ]);
    const afterCompactRo = dispatchHookEvent('PreInvocation', {
      conversationId: convIntent,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '继续检查代码'
    }, { ...env, now: now + 100 });
    assert.equal(
      (afterCompactRo.injectSteps || []).some((s) => /UI Craft|ui-craft/.test(s.systemMessage?.systemMessage || '')),
      false,
      '非 command 会话压缩后纯只读不得重注 UI Craft'
    );

    // 若同一压缩后会话实际执行了前端写操作，则通过写轨迹重新唤醒锚点
    env.writeTranscript(convIntent, [
      { type: 'USER_INPUT', step_index: 1, content: '帮我重构控制台弹窗布局' },
      { type: 'CHECKPOINT', step_index: 2, content: '# compacted' },
      { type: 'USER_INPUT', step_index: 3, content: '继续检查代码' },
      { type: 'PLANNER_RESPONSE', step_index: 4, tool_calls: [{ name: 'edit_file', args: { Path: 'src/views/Modal.tsx' } }] }
    ]);
    const reinjectOnWrite = dispatchHookEvent('PreInvocation', {
      conversationId: convIntent,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 2,
      lastUserInput: '继续检查代码'
    }, { ...env, now: now + 200 });
    assert.equal(reinjectOnWrite.injectSteps?.length, 1);
    assert.match(reinjectOnWrite.injectSteps[0].systemMessage.systemMessage, /压缩后锚点重注·UI Craft/);

    // 2. 通过显式 /ui-craft（prevUi.signal === 'command'）开启 -> 压缩后即使仅发中性“继续”或只读也无条件重注一次
    const convCmd = 'c-compact-cmd';
    const firstCmd = dispatchHookEvent('PreInvocation', {
      conversationId: convCmd,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '/ui-craft 做个监控看板'
    }, { ...env, now: now + 300 });
    assert.equal(firstCmd.injectSteps?.length, 1);
    assert.match(firstCmd.injectSteps[0].systemMessage.systemMessage, /显式指令 \/ui-craft/);

    env.writeTranscript(convCmd, [
      { type: 'USER_INPUT', step_index: 1, content: '/ui-craft 做个监控看板' },
      { type: 'CHECKPOINT', step_index: 2, content: '# compacted 1' },
      { type: 'USER_INPUT', step_index: 3, content: '继续' }
    ]);
    const cmdCompact1 = dispatchHookEvent('PreInvocation', {
      conversationId: convCmd,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '继续'
    }, { ...env, now: now + 400 });
    const cmdUiCompactSteps = (cmdCompact1.injectSteps || []).filter((s) => /UI Craft/.test(s.systemMessage?.systemMessage || ''));
    assert.equal(cmdUiCompactSteps.length, 1, 'command 会话压缩后应无条件重注一次');
    assert.match(cmdUiCompactSteps[0].systemMessage.systemMessage, /压缩后锚点重注·UI Craft/);

    // 同压缩区间不再重复重注
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convCmd,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '继续'
    }, { ...env, now: now + 500 }), {});

    // 再次压缩且无新 /ui-craft 与前端信号时，不再继续无条件重注（仅一次）
    env.writeTranscript(convCmd, [
      { type: 'USER_INPUT', step_index: 1, content: '/ui-craft 做个监控看板' },
      { type: 'CHECKPOINT', step_index: 2, content: '# compacted 1' },
      { type: 'USER_INPUT', step_index: 3, content: '继续' },
      { type: 'CHECKPOINT', step_index: 4, content: '# compacted 2' },
      { type: 'USER_INPUT', step_index: 5, content: '继续查日志' }
    ]);
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: convCmd,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '继续查日志'
    }, { ...env, now: now + 600 }), {});
  } finally {
    env.cleanup();
  }
});

test('A2 注入结果回采: 触发 ui_craft / sculta_3d / swarm_playbook 注入时追加 pending-signals.jsonl 且受 evolution 开关控制', () => {
  const env = createUiCraftFixture();
  const now = 1_798_030_000_000;
  try {
    const virtualWs = join(env.root, 'nonexistent-virtual-ws');
    const expectedWsHash = workspaceHash(virtualWs, { requireExists: false });

    // 1. UI Craft 注入 -> ui_craft
    const uiRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-sig-ui',
      workspacePaths: [virtualWs],
      invocationNum: 0,
      lastUserInput: '帮我优化控制台弹窗样式'
    }, { ...env, now });
    assert.equal(uiRes.injectSteps?.length, 1);

    // 2. Sculta 3D 注入 -> sculta_3d
    const s3dRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-sig-s3d',
      workspacePaths: [virtualWs],
      invocationNum: 0,
      lastUserInput: '用 sculta 建一个法兰 3D 模型并导出 .glb'
    }, { ...env, now: now + 100 });
    assert.equal(s3dRes.injectSteps?.length, 1);

    // 3. Swarm 配表注入 -> swarm_role_table
    const swarmRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-sig-swarm',
      workspacePaths: [virtualWs],
      invocationNum: 0,
      lastUserInput: '/swarm 并行实施'
    }, { ...env, now: now + 200 });
    assert.equal(swarmRes.injectSteps?.length, 1);

    const records = env.readPendingSignals();
    assert.equal(records.length, 3);
    assert.ok(records.every((r) => r.signalType === 'inject' && r.workspaceHash === expectedWsHash));

    const uiSig = records.find((r) => r.target === 'ui_craft');
    assert.ok(uiSig);
    assert.equal(uiSig.conversationId, 'c-sig-ui');
    assert.equal(uiSig.fingerprint, 'ui_craft:intent');
    assert.deepEqual(uiSig.payload, { channel: 'ui_craft', signal: 'intent' });
    assert.equal(uiSig.ts, now);

    const s3dSig = records.find((r) => r.target === 'sculta_3d');
    assert.ok(s3dSig);
    assert.equal(s3dSig.conversationId, 'c-sig-s3d');
    assert.equal(s3dSig.fingerprint, 'sculta_3d:intent');
    assert.deepEqual(s3dSig.payload, { channel: 'sculta_3d', signal: 'intent' });

    const swarmSig = records.find((r) => r.target === 'swarm_role_table');
    assert.ok(swarmSig);
    assert.equal(swarmSig.conversationId, 'c-sig-swarm');
    assert.equal(swarmSig.fingerprint, 'swarm_role_table:command');
    assert.deepEqual(swarmSig.payload, { channel: 'swarm_role_table', signal: 'command' });

    // 4. 关闭 evolution.frictionCollectionEnabled 或 evolution.enabled 时不再追加信号
    saveSettings({
      modules: { quotaGuard: { evolution: { frictionCollectionEnabled: false } } }
    }, { dataDir: env.dataDir });
    const uiDisabledCollect = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-sig-ui-off1',
      workspacePaths: [virtualWs],
      invocationNum: 0,
      lastUserInput: '帮我优化控制台弹窗样式'
    }, { ...env, now: now + 300 });
    assert.equal(uiDisabledCollect.injectSteps?.length, 1, '关闭摩擦采集不得影响按需注入主流程');
    assert.equal(env.readPendingSignals().length, 3);

    saveSettings({
      modules: { quotaGuard: { evolution: { enabled: false, frictionCollectionEnabled: true } } }
    }, { dataDir: env.dataDir });
    const uiDisabledEvo = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-sig-ui-off2',
      workspacePaths: [virtualWs],
      invocationNum: 0,
      lastUserInput: '帮我优化控制台弹窗样式'
    }, { ...env, now: now + 400 });
    assert.equal(uiDisabledEvo.injectSteps?.length, 1);
    assert.equal(env.readPendingSignals().length, 3);
  } finally {
    env.cleanup();
  }
});
