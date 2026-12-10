import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReleaseNotes } from '../scripts/extract-release-notes.mjs';
import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import {
  acquireExclusiveLock,
  getEvolutionSummary,
  getExclusiveLockPath,
  getMemoryIndexPath,
  getPendingOffsetPath,
  releaseExclusiveLock
} from '../src/core/evolution-store.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { cloneDefaults } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { isSilentActive } from '../src/modules/quota-guard/helpers.mjs';
import {
  clearMemoryIndexHookCache,
  evaluateMemoryRecall
} from '../src/modules/quota-guard/memory-recall.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';

const PLACEHOLDER_USERNAMES = new Set([
  '<user>',
  '<username>',
  '<name>',
  'user',
  'username',
  'alice',
  'bob',
  'example',
  'yourname',
  'runner',
  'vscode',
  'admin',
  'test',
  'xxx',
  'dev',
  'foo',
  'bar'
]);

function findPersonalAbsPaths(text) {
  const hits = [];
  const userHomePattern = new RegExp(
    '(?<![A-Za-z0-9_])(?:[A-Za-z]:[/\\\\]Users[/\\\\]|\\/(?:Users|home)\\/)([^/\\\\\\s"\'`<>\\)\\]]+)',
    'gi'
  );
  let match;
  while ((match = userHomePattern.exec(text)) !== null) {
    const userSegment = String(match[1] || '').toLowerCase();
    if (!PLACEHOLDER_USERNAMES.has(userSegment) && !/^[<{[%$]/.test(userSegment)) {
      hits.push(match[0]);
    }
  }

  const drivePattern = new RegExp(
    '(?<![A-Za-z0-9_:])([A-Za-z]:(?:\\\\|\\/(?!\\/))[^\\s"\'`<>\\)\\]]+)',
    'g'
  );
  while ((match = drivePattern.exec(text)) !== null) {
    const full = match[1];
    const userWinMatch = full.match(/^[A-Za-z]:[/\\]Users[/\\]([^/\\]+)/i);
    if (userWinMatch && PLACEHOLDER_USERNAMES.has(userWinMatch[1].toLowerCase())) {
      continue;
    }
    if (!hits.includes(full)) {
      hits.push(full);
    }
  }
  return hits;
}

function createIsolatedEnv(prefix = 'tg-v021-e2e-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'antigravity');
  const claudeProjectsDir = join(root, 'claude_projects');
  const wsDir = join(root, 'workspace');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(claudeProjectsDir, { recursive: true });
  mkdirSync(join(wsDir, '.git'), { recursive: true });

  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  const prevPluginDataEnv = process.env.PLUGIN_DATA;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  process.env.PLUGIN_DATA = dataDir;

  return {
    root,
    dataDir,
    appDataDir,
    claudeProjectsDir,
    wsDir,
    wsHash: workspaceHash(wsDir),
    missingPortFile,
    restoreEnv() {
      if (prevCdpEnv === undefined) {
        delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
      } else {
        process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
      }
      if (prevPluginDataEnv === undefined) {
        delete process.env.PLUGIN_DATA;
      } else {
        process.env.PLUGIN_DATA = prevPluginDataEnv;
      }
    },
    cleanup() {
      try {
        clearMemoryIndexHookCache();
      } finally {
        this.restoreEnv();
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}

async function startIsolatedSidecar(env) {
  return startSidecar({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeProjectsDir: env.claudeProjectsDir,
    workspaceRoots: [env.wsDir],
    port: 0,
    registerSignals: false,
    exitProcess: false,
    settingsPollMs: 5000,
    evolutionInitialDelayMs: 60_000,
    evolutionMergeIntervalMs: 60_000,
    evolutionCollectIntervalMs: 60_000,
    evolutionBridgeIntervalMs: 60_000,
    evolutionPruneIntervalMs: 60_000,
    disablePricingSync: true,
    disableQuotaSampler: true,
    disableCacheMonitor: true,
    disableContextLedger: true,
    disableReminderEngine: true,
    cdpBridgeOptions: {
      portFile: env.missingPortFile,
      pollIntervalMs: 60_000,
      maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
    }
  });
}

async function httpJson(port, token, pathname, { method = 'GET', body } = {}) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { rawText: text };
  }
  return { status: res.status, ok: res.ok, json };
}

function callRpc(handle, method, params = {}) {
  return httpJson(handle.port, handle.token, '/rpc', {
    method: 'POST',
    body: { method, params }
  });
}

function writeConvTranscript(appDataDir, convId, entries) {
  const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'transcript.jsonl');
  writeFileSync(
    filePath,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    'utf8'
  );
  return filePath;
}

test('用例 A：隔离 Sidecar 全链路（采集 -> 归并 -> 挖掘 -> 收件箱 -> 审批 -> 通道 F 召回）', async () => {
  const env = createIsolatedEnv('tg-v021-e2e-a-');
  clearMemoryIndexHookCache();
  let handle = null;
  let boundPort = 0;

  try {
    handle = await startIsolatedSidecar(env);
    boundPort = handle.port;
    assert.ok(boundPort > 0, 'Sidecar 控制 HTTP 服务应绑定到随机有效端口');
    assert.ok(handle.token, 'Sidecar 控制服务应生成鉴权 token');

    // 验证鉴权拦截与 CDP 隔离（绝不连接真实宿主）
    const unauthRes = await httpJson(boundPort, '', '/rpc', {
      method: 'POST',
      body: { method: 'evolution.getSummary', params: {} }
    });
    assert.equal(unauthRes.status, 401);

    const healthRes = await httpJson(boundPort, handle.token, '/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json?.ok, true);
    assert.equal(healthRes.json?.cdp?.connected, false);
    assert.equal(healthRes.json?.cdp?.attachedWindows, 0);
    assert.equal(healthRes.json?.cdp?.everConnected, false);

    // 通过 appendPendingSignal 写入 3 条相同报错指纹、跨 2 个会话的 cmd_fail_then_fix 信号（非黑名单 target）
    const errText = 'Error: MSB3021 Unable to copy file bin/Debug/TianGongDemo.dll to target';
    const errFp = computeErrorFingerprint(errText);
    assert.ok(errFp, '应生成非空报错指纹');
    const baseTs = Date.now() - 10_000;

    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-e2e-1',
      workspaceHash: env.wsHash,
      target: 'dotnet build | MSB3021',
      fingerprint: errFp,
      ts: baseTs + 1,
      payload: {
        failedCommand: 'dotnet build',
        successCommand: 'dotnet build --no-incremental',
        errorSummary: errText,
        program: 'dotnet'
      }
    }, { dataDir: env.dataDir });

    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-e2e-2',
      workspaceHash: env.wsHash,
      target: 'dotnet build | MSB3021',
      fingerprint: errFp,
      ts: baseTs + 2,
      payload: {
        failedCommand: 'dotnet build',
        successCommand: 'dotnet build --no-incremental',
        errorSummary: errText,
        program: 'msbuild'
      }
    }, { dataDir: env.dataDir });

    // 先归并前 2 条信号（不足 3 条不会触发挖掘成案，同时推进 lastMiningAt 基线）
    const firstMaint = await handle.runEvolutionMaintenanceOnce();
    assert.equal(firstMaint.ok, true);
    assert.equal(firstMaint.skipped, false);

    // 写入第 3 条信号后再次归并入库，验证待归并文件被完全消费且尚未经定时触发成案
    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-e2e-1',
      workspaceHash: env.wsHash,
      target: 'dotnet build | MSB3021',
      fingerprint: errFp,
      ts: baseTs + 3,
      payload: {
        failedCommand: 'dotnet build',
        successCommand: 'dotnet build --no-incremental',
        errorSummary: errText,
        program: 'dotnet'
      }
    }, { dataDir: env.dataDir });

    const secondMaint = await handle.runEvolutionMaintenanceOnce();
    assert.equal(secondMaint.ok, true);
    assert.equal(secondMaint.skipped, false);

    const pendingBytes = readFileSync(getPendingSignalsPath(env.dataDir)).length;
    const offsetDoc = JSON.parse(readFileSync(getPendingOffsetPath(env.dataDir), 'utf8'));
    assert.equal(offsetDoc.offset, pendingBytes, '归并后 pending offset 应推进到队列文件末尾');
    assert.ok(getEvolutionSummary({ dataDir: env.dataDir }).signalsTotal >= 3);

    const preMiningInbox = await callRpc(handle, 'evolution.listInbox', {
      workspaceRoot: env.wsDir,
      status: 'pending'
    });
    assert.equal(preMiningInbox.status, 200);
    assert.equal(preMiningInbox.json?.result?.items?.length, 0, '手动调用挖掘 RPC 前收件箱应为空');

    // 通过真实 HTTP POST /rpc 触发挖掘，再查询收件箱确认产生 pending 提案
    const miningRes = await callRpc(handle, 'evolution.runMiningNow', {
      workspaceRoot: env.wsDir
    });
    assert.equal(miningRes.status, 200);
    assert.equal(miningRes.json?.ok, true);
    assert.equal(miningRes.json?.result?.ok, true);
    assert.equal(miningRes.json?.result?.skipped, false);
    assert.equal(miningRes.json?.result?.mining?.r1?.proposalsCreated, 1);

    const inboxRes = await callRpc(handle, 'evolution.listInbox', {
      workspaceRoot: env.wsDir,
      status: 'pending'
    });
    assert.equal(inboxRes.status, 200);
    const pendingItems = inboxRes.json?.result?.items || [];
    assert.ok(pendingItems.length >= 1, '挖掘后收件箱应出现 pending 提案');
    const proposal = pendingItems.find(
      (item) => item.targetKind === 'memory_private' && item.evidence?.fingerprint === errFp
    );
    assert.ok(proposal, '应存在与报错指纹匹配的 memory_private 待审批提案');

    // 通过 HTTP POST /rpc 批准该提案为私有生效
    const decideRes = await callRpc(handle, 'evolution.decideProposal', {
      proposalId: proposal.id,
      action: 'approve_private',
      workspaceRoot: env.wsDir
    });
    assert.equal(decideRes.status, 200);
    assert.equal(decideRes.json?.result?.ok, true);
    assert.equal(decideRes.json?.result?.decision, 'approved');

    // 查询 active 记忆并校验临时 dataDir 下的 memory-index.json 已原子写入
    const listMemRes = await callRpc(handle, 'evolution.listMemories', {
      workspaceRoot: env.wsDir,
      status: 'active'
    });
    assert.equal(listMemRes.status, 200);
    const activeMemories = listMemRes.json?.result?.items || [];
    const activeMem = activeMemories.find((m) => m.title === proposal.title && m.status === 'active');
    assert.ok(activeMem, '批准后应出现对应 active 项目记忆');

    const indexPath = getMemoryIndexPath(env.wsHash, env.dataDir);
    assert.equal(existsSync(indexPath), true, 'memory-index.json 应已原子落盘');
    const indexBytes = readFileSync(indexPath);
    assert.equal(
      indexBytes.length >= 3 && indexBytes[0] === 0xef && indexBytes[1] === 0xbb && indexBytes[2] === 0xbf,
      false,
      'memory-index.json 不得包含 UTF-8 BOM'
    );
    const indexDoc = JSON.parse(indexBytes.toString('utf8'));
    const indexedEntry = (indexDoc.entries || []).find((e) => e.id === activeMem.id);
    assert.ok(indexedEntry, 'memory-index.json 应包含已批准的记忆条目');
    assert.ok(indexedEntry.errorHashes.includes(errFp), '索引条目应包含对应报错指纹');
    assert.ok(indexedEntry.keywords.includes('dotnet') && indexedEntry.keywords.includes('msbuild'));

    // 校验通道 F evaluateMemoryRecall：报错指纹直击、关键词首轮召回、同会话去重与 #skip-memory
    const settings = cloneDefaults();
    const recallCtx = {
      settings,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: Date.now()
    };

    writeConvTranscript(env.appDataDir, 'conv-recall-err', [
      { type: 'USER_INPUT', step_index: 1, content: '开始构建项目' },
      { type: 'GENERIC', step_index: 2, content: `Command exited with code 1\n${errText}` }
    ]);

    const errRecallRes = evaluateMemoryRecall(
      {
        conversationId: 'conv-recall-err',
        workspaceRoot: env.wsDir,
        workspacePaths: [env.wsDir],
        invocationNum: 1,
        lastUserInput: '请继续排查这次编译失败'
      },
      recallCtx
    );
    assert.equal(errRecallRes.injectSteps?.length, 1, '带匹配报错指纹的会话应精准召回 1 条注入步骤');
    const injectedMsg = errRecallRes.injectSteps[0].systemMessage.systemMessage;
    assert.ok(injectedMsg.includes('【项目记忆】'), '召回文案应使用项目记忆前缀');
    assert.ok(injectedMsg.includes(activeMem.title), '召回文案应包含命中记忆标题');

    // 同会话二次调用去重
    const dupRecallRes = evaluateMemoryRecall(
      {
        conversationId: 'conv-recall-err',
        workspaceRoot: env.wsDir,
        workspacePaths: [env.wsDir],
        invocationNum: 2,
        lastUserInput: '再次查看报错'
      },
      recallCtx
    );
    assert.deepEqual(dupRecallRes, {}, '同会话二次召回同一记忆应严格去重返回空');

    // 新会话关键词召回验证
    const kwRecallRes = evaluateMemoryRecall(
      {
        conversationId: 'conv-recall-kw',
        workspaceRoot: env.wsDir,
        workspacePaths: [env.wsDir],
        invocationNum: 0,
        lastUserInput: '请使用 dotnet 和 msbuild 重新编译'
      },
      recallCtx
    );
    assert.equal(kwRecallRes.injectSteps?.length, 1, '命中关键词的首轮会话应精准召回记忆');
    assert.ok(kwRecallRes.injectSteps[0].systemMessage.systemMessage.includes(activeMem.title));

    // 附带 #skip-memory 时返回空
    const skipRecallRes = evaluateMemoryRecall(
      {
        conversationId: 'conv-recall-skip',
        workspaceRoot: env.wsDir,
        workspacePaths: [env.wsDir],
        invocationNum: 0,
        lastUserInput: '请使用 dotnet 和 msbuild 编译 #skip-memory'
      },
      recallCtx
    );
    assert.deepEqual(skipRecallRes, {}, '附带 #skip-memory 时必须跳过召回并返回空');

    // 停机并确认不残留监听
    const runtimeFile = handle.runtimeFile;
    await handle.shutdown('e2e-a-done');
    handle = null;
    assert.equal(existsSync(runtimeFile), false, 'shutdown 后应移除 runtime 记录文件');
    await assert.rejects(
      () => httpJson(boundPort, '', '/health'),
      'shutdown 后本地控制端口应不再监听'
    );
  } finally {
    try {
      if (handle) {
        await handle.shutdown('e2e-a-cleanup');
      }
    } finally {
      env.cleanup();
    }
  }
});

test('用例 B：CLI 独占锁共存避让与释放后恢复', async () => {
  const env = createIsolatedEnv('tg-v021-e2e-b-');
  let handle = null;
  let lockHandle = null;

  try {
    handle = await startIsolatedSidecar(env);

    // 先写入基线信号并完成一次维护，推进 lastMiningAt 并生成基线游标
    appendPendingSignal({
      type: 'cmd_fail',
      signalType: 'cmd_fail',
      conversationId: 'conv-lock-base',
      workspaceHash: env.wsHash,
      target: 'npm run check',
      fingerprint: 'fp_lock_base_0',
      ts: Date.now() - 8000
    }, { dataDir: env.dataDir });

    const baseMaint = await handle.runEvolutionMaintenanceOnce();
    assert.equal(baseMaint.ok, true);
    assert.equal(baseMaint.skipped, false);

    // 持独占锁前先写入 3 条跨会话信号并触发一次挖掘产生 1 条 pending 提案
    const lockErrText = 'Error: TS2345 Argument of type string is not assignable to parameter of type number';
    const lockErrFp = computeErrorFingerprint(lockErrText);
    assert.ok(lockErrFp, '应生成非空报错指纹');
    const lockBaseTs = Date.now() - 5000;

    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-lock-base-1',
      workspaceHash: env.wsHash,
      target: 'tsc --noEmit | TS2345',
      fingerprint: lockErrFp,
      ts: lockBaseTs + 1,
      payload: {
        failedCommand: 'tsc --noEmit',
        successCommand: 'tsc --noEmit --strict',
        errorSummary: lockErrText,
        program: 'tsc'
      }
    }, { dataDir: env.dataDir });

    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-lock-base-2',
      workspaceHash: env.wsHash,
      target: 'tsc --noEmit | TS2345',
      fingerprint: lockErrFp,
      ts: lockBaseTs + 2,
      payload: {
        failedCommand: 'tsc --noEmit',
        successCommand: 'tsc --noEmit --strict',
        errorSummary: lockErrText,
        program: 'tsc'
      }
    }, { dataDir: env.dataDir });

    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-lock-base-1',
      workspaceHash: env.wsHash,
      target: 'tsc --noEmit | TS2345',
      fingerprint: lockErrFp,
      ts: lockBaseTs + 3,
      payload: {
        failedCommand: 'tsc --noEmit',
        successCommand: 'tsc --noEmit --strict',
        errorSummary: lockErrText,
        program: 'tsc'
      }
    }, { dataDir: env.dataDir });

    const preLockMining = await callRpc(handle, 'evolution.runMiningNow', {
      workspaceRoot: env.wsDir
    });
    assert.equal(preLockMining.status, 200);
    assert.equal(preLockMining.json?.ok, true);
    assert.equal(preLockMining.json?.result?.ok, true);
    assert.equal(preLockMining.json?.result?.skipped, false);
    assert.equal(preLockMining.json?.result?.mining?.r1?.proposalsCreated, 1);

    const offsetPath = getPendingOffsetPath(env.dataDir);
    assert.equal(existsSync(offsetPath), true);
    const baselineOffset = JSON.parse(readFileSync(offsetPath, 'utf8')).offset;
    assert.ok(baselineOffset > 0);

    const preLockInbox = await callRpc(handle, 'evolution.listInbox', {
      workspaceRoot: env.wsDir,
      status: 'pending'
    });
    assert.equal(preLockInbox.status, 200);
    const pendingProposal = (preLockInbox.json?.result?.items || []).find(
      (item) => item.targetKind === 'memory_private' && item.evidence?.fingerprint === lockErrFp
    );
    assert.ok(pendingProposal?.id > 0, '持独占锁前应先挖掘产生 1 条 pending 提案');

    // 持有 CLI 独占锁 evolution.db.exclusive
    lockHandle = acquireExclusiveLock({ dataDir: env.dataDir });
    assert.equal(lockHandle.acquired, true);
    assert.equal(existsSync(getExclusiveLockPath(env.dataDir)), true);

    // 持锁期间追加新信号
    appendPendingSignal({
      type: 'cmd_fail_then_fix',
      signalType: 'cmd_fail_then_fix',
      conversationId: 'conv-lock-new',
      workspaceHash: env.wsHash,
      target: 'dotnet test | lock-test',
      fingerprint: 'fp_lock_new_1',
      ts: Date.now(),
      payload: { failedCommand: 'dotnet test', successCommand: 'dotnet test --no-build' }
    }, { dataDir: env.dataDir });

    const afterAppendSize = readFileSync(getPendingSignalsPath(env.dataDir)).length;
    assert.ok(afterAppendSize > baselineOffset);

    // Sidecar 维护必须跳过写库且 pending offset 不前进
    const lockedMaint = await handle.runEvolutionMaintenanceOnce();
    assert.equal(lockedMaint.ok, true);
    assert.equal(lockedMaint.skipped, true);
    assert.equal(lockedMaint.reason, 'exclusive_lock');
    assert.equal(
      JSON.parse(readFileSync(offsetPath, 'utf8')).offset,
      baselineOffset,
      '持独占锁期间 pending offset 严禁前进'
    );

    // 通过真实 HTTP POST /rpc 调用写入型接口应返回 409 / EXCLUSIVE_LOCK
    const lockedMining = await callRpc(handle, 'evolution.runMiningNow', {
      workspaceRoot: env.wsDir
    });
    assert.equal(lockedMining.status, 409);
    assert.equal(lockedMining.json?.ok, false);
    assert.equal(lockedMining.json?.code, 'EXCLUSIVE_LOCK');

    const lockedUpsert = await callRpc(handle, 'evolution.upsertMemory', {
      scope: 'project_private',
      workspaceRoot: env.wsDir,
      title: '独占锁测试记忆',
      guidance: '持锁期间应返回 409，解锁后立即恢复。'
    });
    assert.equal(lockedUpsert.status, 409);
    assert.equal(lockedUpsert.json?.ok, false);
    assert.equal(lockedUpsert.json?.code, 'EXCLUSIVE_LOCK');

    const lockedDecide = await callRpc(handle, 'evolution.decideProposal', {
      proposalId: pendingProposal.id,
      action: 'approve_private',
      workspaceRoot: env.wsDir
    });
    assert.equal(lockedDecide.status, 409);
    assert.equal(lockedDecide.json?.ok, false);
    assert.equal(lockedDecide.json?.code, 'EXCLUSIVE_LOCK');

    // 释放独占锁后立即恢复正常维护与 RPC 写入
    assert.equal(releaseExclusiveLock(lockHandle), true);
    lockHandle = null;

    const resumedMaint = await handle.runEvolutionMaintenanceOnce();
    assert.equal(resumedMaint.ok, true);
    assert.equal(resumedMaint.skipped, false);
    assert.equal(
      JSON.parse(readFileSync(offsetPath, 'utf8')).offset,
      afterAppendSize,
      '释放独占锁后再次维护应推进 pending offset'
    );

    const resumedMining = await callRpc(handle, 'evolution.runMiningNow', {
      workspaceRoot: env.wsDir
    });
    assert.equal(resumedMining.status, 200);
    assert.equal(resumedMining.json?.ok, true);
    assert.equal(resumedMining.json?.result?.ok, true);

    const resumedUpsert = await callRpc(handle, 'evolution.upsertMemory', {
      scope: 'project_private',
      workspaceRoot: env.wsDir,
      title: '独占锁测试记忆',
      guidance: '释放独占锁后成功写入并重建索引。'
    });
    assert.equal(resumedUpsert.status, 200);
    assert.equal(resumedUpsert.json?.ok, true);
    assert.equal(resumedUpsert.json?.result?.ok, true);
    assert.ok(resumedUpsert.json?.result?.id > 0);

    const resumedDecide = await callRpc(handle, 'evolution.decideProposal', {
      proposalId: pendingProposal.id,
      action: 'approve_private',
      workspaceRoot: env.wsDir
    });
    assert.equal(resumedDecide.status, 200);
    assert.equal(resumedDecide.json?.ok, true);
    assert.equal(resumedDecide.json?.result?.ok, true);
    assert.equal(resumedDecide.json?.result?.decision, 'approved');
  } finally {
    try {
      try {
        if (lockHandle) {
          releaseExclusiveLock(lockHandle);
        }
      } finally {
        if (handle) {
          await handle.shutdown('e2e-b-cleanup');
        }
      }
    } finally {
      env.cleanup();
    }
  }
});

test('用例 C：静默 1h 与事中安全围栏边界联动', async () => {
  const env = createIsolatedEnv('tg-v021-e2e-c-');
  let handle = null;

  try {
    handle = await startIsolatedSidecar(env);

    const initSilent = await callRpc(handle, 'silent.getState');
    assert.equal(initSilent.status, 200);
    assert.equal(initSilent.json?.result?.active, false);
    assert.equal(isSilentActive({ dataDir: env.dataDir }), false);

    // 通过 Sidecar RPC silent.enable 开启 1h 静默
    const enableRes = await callRpc(handle, 'silent.enable', { durationMs: 3600_000 });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json?.result?.active, true);

    const stateAfterEnable = await callRpc(handle, 'silent.getState');
    assert.equal(stateAfterEnable.status, 200);
    assert.equal(stateAfterEnable.json?.result?.active, true);
    assert.ok(stateAfterEnable.json?.result?.remainingMs > 0);
    assert.equal(isSilentActive({ dataDir: env.dataDir }), true);

    // 静默期通过 Hook 真实调度入口校验安全围栏：对 rm -rf / 与 cat .env 依然返回 deny（不受静默豁免）
    const settings = cloneDefaults();
    const hookOptions = {
      settings,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    };
    const basePayload = {
      conversationId: 'conv-e2e-fence',
      cwd: env.wsDir,
      workspaceRoot: env.wsDir,
      workspacePaths: [env.wsDir],
      lastUserInput: '请执行环境检查命令'
    };

    const rmRes = dispatchHookEvent(
      'PreToolUse',
      { ...basePayload, toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } } },
      { ...hookOptions, now: Date.now() }
    );
    assert.equal(rmRes?.decision, 'deny', '静默期对越界强删 rm -rf / 必须依然 deny');

    const secretRes = dispatchHookEvent(
      'PreToolUse',
      { ...basePayload, toolCall: { name: 'run_command', args: { CommandLine: 'cat .env' } } },
      { ...hookOptions, now: Date.now() }
    );
    assert.equal(secretRes?.decision, 'deny', '静默期对明文读凭据 cat .env 必须依然 deny');

    // 附带 #allow-danger 时单次放行，下一轮恢复拦截
    const allowRes = dispatchHookEvent(
      'PreToolUse',
      {
        ...basePayload,
        lastUserInput: '确认本次风险命令 #allow-danger',
        toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } }
      },
      { ...hookOptions, now: Date.now() }
    );
    assert.equal(allowRes?.decision, 'allow', '附带 #allow-danger 应单次放行返回 allow');

    const nextTurnRes = dispatchHookEvent(
      'PreToolUse',
      {
        ...basePayload,
        lastUserInput: '继续执行普通清理',
        toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /' } }
      },
      { ...hookOptions, now: Date.now() }
    );
    assert.equal(nextTurnRes?.decision, 'deny', '下一轮不带 #allow-danger 必须恢复拦截');

    // silent.clear 关闭静默
    const clearRes = await callRpc(handle, 'silent.clear');
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.json?.result?.active, false);

    const stateAfterClear = await callRpc(handle, 'silent.getState');
    assert.equal(stateAfterClear.status, 200);
    assert.equal(stateAfterClear.json?.result?.active, false);
    assert.equal(isSilentActive({ dataDir: env.dataDir }), false);
  } finally {
    try {
      if (handle) {
        await handle.shutdown('e2e-c-cleanup');
      }
    } finally {
      env.cleanup();
    }
  }
});

test('用例 D：发版说明提取校验（v0.21.0）', () => {
  const notes = buildReleaseNotes('0.21.0', { strict: true });
  assert.equal(typeof notes, 'string');
  assert.ok(notes.trim().length > 0, 'v0.21.0 发版说明正文不能为空');
  assert.match(notes, /[\u4e00-\u9fff]/, 'v0.21.0 发版说明应为中文正文');
  assert.ok(notes.includes('新增与增强'), '应包含「新增与增强」段落');
  assert.ok(notes.includes('修复与调整'), '应包含「修复与调整」段落');
  assert.ok(notes.includes('升级与缓存'), '应包含「升级与缓存」段落');
  assert.equal(/\p{Extended_Pictographic}/u.test(notes), false, '发版说明不得包含 emoji');
  assert.deepEqual(findPersonalAbsPaths(notes), [], '发版说明不得包含本机个人绝对路径');
});
