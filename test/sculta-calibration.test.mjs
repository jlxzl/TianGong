/**
 * 天工（TianGong）Sculta 3D 通道校准闭环（v0.22.0 §4）单元测试
 * 覆盖：
 * 1. sculta_3d 与 sculta3d 双通道名在 R2 门禁校准中的 <5 保留、>=5 生成提案与 pending 去重
 * 2. D6（30 分钟窗口）+ R2 完整串联（未到期延期、窗口内有编辑不触发、窗口外/无编辑累计触发）
 * 3. 提案生成与审批通过绝不自动改动 settings.json
 * 4. getScultaInjectStats 与 buildCapabilitiesSnapshot({ dataDir }) 聚合统计与缺省/空库/损坏库 Fail-Open
 */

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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readEvents } from '../src/core/events.mjs';
import {
  applyInboxProposalDecision,
  runDeterministicMining
} from '../src/core/evolution-engine.mjs';
import {
  getEvolutionDbPath,
  getScultaInjectStats,
  insertFrictionSignals,
  listInboxProposals,
  openEvolutionDb
} from '../src/core/evolution-store.mjs';
import { buildCapabilitiesSnapshot } from '../src/core/runtime-overview.mjs';
import { cloneDefaults, loadSettings, saveSettings } from '../src/core/settings.mjs';
import { workspaceHash as computeWorkspaceHash } from '../src/core/workspace-key.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function makeTempDir(prefix = 'tg-sculta-cal-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ZERO_STATS = Object.freeze({
  totalInjects: 0,
  editedCount: 0,
  noEditCount: 0,
  pendingCount: 0,
  adoptionRatePct: null,
  lastInjectAt: 0
});

test('R2 Sculta 校准闭环：兼容 sculta_3d 与 sculta3d，4 条不消费保留、第 5 条触发提案且去重不重复新建', () => {
  for (const channelName of ['sculta_3d', 'sculta3d']) {
    const dataDir = makeTempDir(`tg-sculta-r2-${channelName}-`);
    const wsHash = `ws-${channelName}-01`;
    const now = Date.parse('2026-12-10T12:00:00Z');

    // 1) 先写入 4 条 no_edit outcome -> 不足 5 条，不得生成提案且不得提前消费
    const firstFour = [];
    for (let i = 1; i <= 4; i++) {
      firstFour.push({
        uid: `out-${channelName}-${i}`,
        ts: now - (10 - i) * 1000,
        workspaceHash: wsHash,
        conversationId: `conv-${channelName}-${i}`,
        signalType: 'inject_outcome',
        target: channelName,
        fingerprint: 'no_edit',
        payload: { channel: channelName, outcome: 'no_edit' }
      });
    }
    insertFrictionSignals(firstFour, { dataDir, now });

    const runBelow = runDeterministicMining({ dataDir, workspaceHash: wsHash, now });
    assert.equal(runBelow.skipped, false);
    assert.equal(runBelow.r2.proposalsCreated, 0, `${channelName} 仅 4 条 no_edit 时不应生成提案`);
    assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash }).length, 0);

    const dbMid = openEvolutionDb({ dataDir, readOnly: true });
    try {
      const pendingRows = dbMid
        .prepare("SELECT processed FROM friction_signals WHERE signal_type = 'inject_outcome' AND workspace_hash = ?")
        .all(wsHash);
      assert.equal(pendingRows.length, 4);
      assert.ok(pendingRows.every((r) => r.processed === 0), `${channelName} 不足 5 条时必须保持 processed=0`);
    } finally {
      dbMid.close();
    }

    // 2) 补齐第 5 条 no_edit -> 累计达 5 条，生成 1 条 tiangong_calibration 提案并消费全部 5 条
    insertFrictionSignals(
      [
        {
          uid: `out-${channelName}-5`,
          ts: now + 1000,
          workspaceHash: wsHash,
          conversationId: `conv-${channelName}-5`,
          signalType: 'inject_outcome',
          target: channelName,
          fingerprint: 'no_edit',
          payload: { channel: channelName, outcome: 'no_edit' }
        }
      ],
      { dataDir, now: now + 1000 }
    );

    const runReach = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 2000 });
    assert.equal(runReach.skipped, false);
    assert.equal(runReach.r2.proposalsCreated, 1);
    assert.equal(runReach.r2.consumedSignals, 5);

    const proposals = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].targetKind, 'tiangong_calibration');
    assert.equal(proposals[0].title, '建议收窄 Sculta 3D 触发词或补充排除词');
    assert.match(proposals[0].rationale, /30 分钟/);
    assert.match(proposals[0].rationale, /no_edit >= 5/);
    assert.equal(proposals[0].estimatedTokenTax, 0);
    assert.equal(proposals[0].evidence.count, 5);
    assert.equal(proposals[0].evidence.channel, 'sculta_3d');
    assert.deepEqual([...proposals[0].evidence.sessions].sort(), [
      `conv-${channelName}-1`,
      `conv-${channelName}-2`,
      `conv-${channelName}-3`,
      `conv-${channelName}-4`,
      `conv-${channelName}-5`
    ]);
    assert.deepEqual(proposals[0].draftPayload.settingPath, 'sculta3d.autoInjectEnabled');
    assert.equal(proposals[0].draftPayload.currentValue, true);
    assert.equal(proposals[0].draftPayload.suggestedValue, false);
    assert.equal(proposals[0].draftPayload.suggestionType, 'narrow_trigger_or_add_exclusions');

    const dbDone = openEvolutionDb({ dataDir, readOnly: true });
    try {
      const consumedRows = dbDone
        .prepare("SELECT processed FROM friction_signals WHERE signal_type = 'inject_outcome' AND workspace_hash = ?")
        .all(wsHash);
      assert.ok(consumedRows.every((r) => r.processed === 1), '生成提案后 5 条信号均应标记 processed=1');
    } finally {
      dbDone.close();
    }

    // 3) 空转重复执行不重复建提案
    const runRepeat = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 3000 });
    assert.equal(runRepeat.r2.proposalsCreated, 0);
    assert.equal(runRepeat.r2.deduplicated, 0);
    assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' }).length, 1);

    // 4) pending 态下再来 5 条 no_edit 命中去重累加 evidence.count=10，不增新行
    const nextFive = [];
    for (let i = 6; i <= 10; i++) {
      nextFive.push({
        uid: `out-${channelName}-${i}`,
        ts: now + i * 1000,
        workspaceHash: wsHash,
        conversationId: `conv-${channelName}-${i}`,
        signalType: 'inject_outcome',
        target: channelName,
        fingerprint: 'no_edit',
        payload: { channel: channelName, outcome: 'no_edit' }
      });
    }
    insertFrictionSignals(nextFive, { dataDir, now: now + 15_000 });
    const runDup = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 20_000 });
    assert.equal(runDup.r2.proposalsCreated, 0);
    assert.equal(runDup.r2.deduplicated, 1);
    const afterDup = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
    assert.equal(afterDup.length, 1);
    assert.equal(afterDup[0].evidence.count, 10);
  }
});

test('D6 + R2 全链路串联：30 分钟窗口内有写操作产出 edited 不触发提案，无写操作/超时写产出 no_edit 并触发提案', () => {
  const dataDir = makeTempDir('tg-sculta-d6r2-data-');
  const appDataDir = makeTempDir('tg-sculta-d6r2-app-');
  const wsRoot = makeTempDir('tg-sculta-d6r2-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const t0 = Date.parse('2026-12-10T10:00:00Z');

  // 辅助：在 appDataDir 创建仅含指定时间写操作的 transcript.jsonl
  const writeEditTranscript = (convId, editTs) => {
    const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        ts: editTs,
        tool_calls: [{ name: 'edit_file', args: { TargetFile: join(wsRoot, 'src', 'Scene.tsx') } }]
      }) + '\n',
      'utf8'
    );
  };

  // A. 5 个带写操作的注入（4 个通过 transcript edit_file、1 个通过 repeat_file_edit 摩擦信号）
  const editedConvIds = [
    '11111111-1111-1111-1111-111111111101',
    '11111111-1111-1111-1111-111111111102',
    '11111111-1111-1111-1111-111111111103',
    '11111111-1111-1111-1111-111111111104'
  ];
  const signals = [];
  editedConvIds.forEach((cid, idx) => {
    const ch = idx % 2 === 0 ? 'sculta_3d' : 'sculta3d';
    writeEditTranscript(cid, t0 + (idx + 2) * 60_000);
    signals.push({
      uid: `inj-edit-${idx}`,
      ts: t0,
      workspaceHash: wsHash,
      conversationId: cid,
      signalType: 'inject',
      target: ch,
      payload: { channel: ch, signal: 'intent' }
    });
  });

  const sigEditCid = '11111111-1111-1111-1111-111111111105';
  signals.push(
    {
      uid: 'inj-edit-sig',
      ts: t0,
      workspaceHash: wsHash,
      conversationId: sigEditCid,
      signalType: 'inject',
      target: 'sculta_3d',
      payload: { channel: 'sculta_3d', signal: 'compaction' }
    },
    {
      uid: 'edit-sig-window',
      ts: t0 + 8 * 60_000,
      workspaceHash: wsHash,
      conversationId: sigEditCid,
      signalType: 'repeat_file_edit',
      target: 'src/Scene.tsx'
    }
  );

  // B. 1 个当前尚未满 30 分钟且无写操作的注入（t0 + 10m 跑时应延期保持 pending）
  const lateWriteCid = '11111111-1111-1111-1111-111111111106';
  writeEditTranscript(lateWriteCid, t0 + 35 * 60_000); // 超出 30m 窗口，不计为 edited
  signals.push({
    uid: 'inj-noedit-1',
    ts: t0,
    workspaceHash: wsHash,
    conversationId: lateWriteCid,
    signalType: 'inject',
    target: 'sculta_3d',
    payload: { channel: 'sculta_3d', signal: 'intent' }
  });

  insertFrictionSignals(signals, { dataDir, now: t0 });

  // 第 1 次挖掘在 t0 + 10m：5 条 edited 立即结案，1 条无写操作在 30m 窗口内被延期
  const earlyRes = runDeterministicMining({
    dataDir,
    appDataDir,
    workspaceHash: wsHash,
    now: t0 + 10 * 60_000
  });
  assert.equal(earlyRes.d6.processedInjects, 5);
  assert.equal(earlyRes.d6.edited, 5);
  assert.equal(earlyRes.d6.noEdit, 0);
  assert.equal(earlyRes.d6.deferred, 1);
  assert.equal(earlyRes.r2.proposalsCreated, 0, '5 条 edited 绝对不能触发校准提案');
  assert.equal(earlyRes.r2.consumedSignals, 5, 'edited outcome 应立即被消费标记 processed=1');
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash }).length, 0);

  // 补齐另外 4 条（混合 sculta_3d 与 sculta3d）无写操作的注入
  const moreNoEdit = [];
  for (let i = 2; i <= 5; i++) {
    const ch = i % 2 === 0 ? 'sculta3d' : 'sculta_3d';
    moreNoEdit.push({
      uid: `inj-noedit-${i}`,
      ts: t0 + i * 1000,
      workspaceHash: wsHash,
      conversationId: `11111111-1111-1111-1111-11111111120${i}`,
      signalType: 'inject',
      target: ch,
      payload: { channel: ch, signal: 'intent' }
    });
  }
  insertFrictionSignals(moreNoEdit, { dataDir, now: t0 + 10 * 60_000 });

  // 推进至 t0 + 31m：窗口到期，5 条全部结案为 no_edit 并触发 1 条校准提案
  const lateRes = runDeterministicMining({
    dataDir,
    appDataDir,
    workspaceHash: wsHash,
    now: t0 + 31 * 60_000
  });
  assert.equal(lateRes.d6.processedInjects, 5);
  assert.equal(lateRes.d6.edited, 0);
  assert.equal(lateRes.d6.noEdit, 5);
  assert.equal(lateRes.d6.deferred, 0);
  assert.equal(lateRes.r2.proposalsCreated, 1);

  const inbox = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].targetKind, 'tiangong_calibration');
  assert.equal(inbox[0].draftPayload.settingPath, 'sculta3d.autoInjectEnabled');
  assert.equal(inbox[0].evidence.count, 5);
});

test('校准提案生成与审批绝不自动改写 settings.json（空配置与预存配置均保持原状）', () => {
  const now = Date.parse('2026-12-10T16:00:00Z');

  // 场景 1：dataDir 初始无 settings.json
  const dataDirNoCfg = makeTempDir('tg-sculta-nocfg-');
  const wsNoCfg = 'ws-sculta-nocfg';
  insertFrictionSignals(
    Array.from({ length: 5 }, (_, idx) => ({
      uid: `nocfg-${idx}`,
      ts: now - 10_000 + idx * 100,
      workspaceHash: wsNoCfg,
      conversationId: `conv-nocfg-${idx}`,
      signalType: 'inject_outcome',
      target: 'sculta_3d',
      fingerprint: 'no_edit',
      payload: { channel: 'sculta_3d', outcome: 'no_edit' }
    })),
    { dataDir: dataDirNoCfg, now }
  );

  const m1 = runDeterministicMining({ dataDir: dataDirNoCfg, workspaceHash: wsNoCfg, now });
  assert.equal(m1.r2.proposalsCreated, 1);
  assert.equal(existsSync(join(dataDirNoCfg, 'settings.json')), false, 'R2 生成提案不得创建 settings.json');

  const p1 = listInboxProposals({ dataDir: dataDirNoCfg, workspaceHash: wsNoCfg, status: 'pending' })[0];
  const dec1 = applyInboxProposalDecision({
    dataDir: dataDirNoCfg,
    proposalId: p1.id,
    decision: 'approved',
    now: now + 1000
  });
  assert.equal(dec1.ok, true);
  assert.equal(dec1.targetKind, 'tiangong_calibration');
  assert.equal(existsSync(join(dataDirNoCfg, 'settings.json')), false, '审批 tiangong_calibration 提案不得写入 settings.json');

  const ackEvents = readEvents({ dataDir: dataDirNoCfg, rule: 'calibration_acknowledged' });
  assert.equal(ackEvents.length, 1);
  assert.equal(ackEvents[0].target, 'sculta3d.autoInjectEnabled');

  // 场景 2：预先存在 settings.json（含 autoInjectEnabled=false 时应准确反映 currentValue=false，且文件内容零改动）
  const dataDirWithCfg = makeTempDir('tg-sculta-withcfg-');
  const wsWithCfg = 'ws-sculta-withcfg';
  const preset = cloneDefaults();
  preset.modules.quotaGuard.sculta3d.autoInjectEnabled = false;
  saveSettings(preset, { dataDir: dataDirWithCfg });
  const settingsPath = join(dataDirWithCfg, 'settings.json');
  const beforeRaw = readFileSync(settingsPath, 'utf8');

  insertFrictionSignals(
    Array.from({ length: 5 }, (_, idx) => ({
      uid: `withcfg-${idx}`,
      ts: now - 10_000 + idx * 100,
      workspaceHash: wsWithCfg,
      conversationId: `conv-withcfg-${idx}`,
      signalType: 'inject_outcome',
      target: 'sculta3d',
      fingerprint: 'no_edit',
      payload: { channel: 'sculta3d', outcome: 'no_edit' }
    })),
    { dataDir: dataDirWithCfg, now }
  );

  const m2 = runDeterministicMining({ dataDir: dataDirWithCfg, workspaceHash: wsWithCfg, now });
  assert.equal(m2.r2.proposalsCreated, 1);
  const p2 = listInboxProposals({ dataDir: dataDirWithCfg, workspaceHash: wsWithCfg, status: 'pending' })[0];
  assert.equal(p2.draftPayload.currentValue, false);

  const dec2 = applyInboxProposalDecision({
    dataDir: dataDirWithCfg,
    proposalId: p2.id,
    decision: 'approved',
    now: now + 1000
  });
  assert.equal(dec2.ok, true);
  assert.equal(readFileSync(settingsPath, 'utf8'), beforeRaw, 'settings.json 必须保持字节级完全不变');
  assert.equal(loadSettings({ dataDir: dataDirWithCfg }).modules.quotaGuard.sculta3d.autoInjectEnabled, false);
});

test('getScultaInjectStats 与 buildCapabilitiesSnapshot 聚合精确且缺省/空库/损坏库 Fail-Open 返回零值', () => {
  const settings = cloneDefaults();

  // 1) buildCapabilitiesSnapshot 未传 dataDir 或空白 dataDir -> 严禁读本机真实目录，返回零值默认对象
  const capNoDataDir = buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings });
  assert.deepEqual(capNoDataDir.scultaInjectStats, ZERO_STATS);
  const capBlankDataDir = buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings, dataDir: '   ' });
  assert.deepEqual(capBlankDataDir.scultaInjectStats, ZERO_STATS);

  // 2) 空 dataDir（尚未创建 evolution.db）-> 返回零值且不主动新建库文件
  const emptyDir = makeTempDir('tg-sculta-empty-');
  assert.deepEqual(getScultaInjectStats({ dataDir: emptyDir }), ZERO_STATS);
  assert.equal(existsSync(getEvolutionDbPath(emptyDir)), false, '只读查询不得创建 evolution.db');
  assert.deepEqual(
    buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings, dataDir: emptyDir }).scultaInjectStats,
    ZERO_STATS
  );

  // 3) 已建库但仅含非 Sculta 信号 -> 返回零值
  const noiseDir = makeTempDir('tg-sculta-noise-');
  const tBase = Date.parse('2026-12-10T14:00:00Z');
  insertFrictionSignals(
    [
      {
        uid: 'ui-only-1',
        ts: tBase,
        workspaceHash: 'ws-noise',
        conversationId: 'c-noise',
        signalType: 'inject',
        target: 'ui_craft'
      },
      {
        uid: 'ui-only-out-1',
        ts: tBase + 1000,
        workspaceHash: 'ws-noise',
        conversationId: 'c-noise',
        signalType: 'inject_outcome',
        target: 'ui_craft',
        fingerprint: 'edited'
      }
    ],
    { dataDir: noiseDir, now: tBase }
  );
  assert.deepEqual(getScultaInjectStats({ dataDir: noiseDir }), ZERO_STATS);

  // 4) 仅待观察 inject（processed=0 且无 outcome）-> adoptionRatePct=null，pendingCount=totalInjects
  const pendingDir = makeTempDir('tg-sculta-pending-');
  insertFrictionSignals(
    [
      {
        uid: 'p-inj-1',
        ts: tBase + 1000,
        workspaceHash: 'ws-p',
        conversationId: 'c-p-1',
        signalType: 'inject',
        target: 'sculta_3d',
        processed: 0
      },
      {
        uid: 'p-inj-2',
        ts: tBase + 5000,
        workspaceHash: 'ws-p',
        conversationId: 'c-p-2',
        signalType: 'inject',
        target: 'sculta3d',
        processed: 0
      }
    ],
    { dataDir: pendingDir, now: tBase }
  );
  assert.deepEqual(getScultaInjectStats({ dataDir: pendingDir }), {
    totalInjects: 2,
    editedCount: 0,
    noEditCount: 0,
    pendingCount: 2,
    adoptionRatePct: null,
    lastInjectAt: tBase + 5000
  });

  // 5) 混合 sculta_3d + sculta3d + ui_craft 干扰项：1 edited / 2 no_edit => 采纳率 33.3%
  const mixedDir = makeTempDir('tg-sculta-mixed-');
  insertFrictionSignals(
    [
      { uid: 'm-inj-1', ts: tBase + 1000, workspaceHash: 'ws-m', conversationId: 'cm-1', signalType: 'inject', target: 'sculta_3d', processed: 1 },
      { uid: 'm-inj-2', ts: tBase + 2000, workspaceHash: 'ws-m', conversationId: 'cm-2', signalType: 'inject', target: 'sculta3d', processed: 1 },
      { uid: 'm-inj-3', ts: tBase + 3000, workspaceHash: 'ws-m', conversationId: 'cm-3', signalType: 'inject', target: 'sculta_3d', processed: 1 },
      { uid: 'm-inj-4', ts: tBase + 9000, workspaceHash: 'ws-m', conversationId: 'cm-4', signalType: 'inject', target: 'sculta3d', processed: 0 },
      { uid: 'm-out-1', ts: tBase + 4000, workspaceHash: 'ws-m', conversationId: 'cm-1', signalType: 'inject_outcome', target: 'sculta_3d', fingerprint: 'edited' },
      { uid: 'm-out-2', ts: tBase + 5000, workspaceHash: 'ws-m', conversationId: 'cm-2', signalType: 'inject_outcome', target: 'sculta3d', fingerprint: 'no_edit' },
      { uid: 'm-out-3', ts: tBase + 6000, workspaceHash: 'ws-m', conversationId: 'cm-3', signalType: 'inject_outcome', target: 'sculta_3d', fingerprint: 'no_edit' },
      // 干扰项：ui_craft 不得计入 Sculta 统计
      { uid: 'm-ui-inj', ts: tBase + 99_000, workspaceHash: 'ws-m', conversationId: 'cm-u', signalType: 'inject', target: 'ui_craft', processed: 0 },
      { uid: 'm-ui-out', ts: tBase + 99_100, workspaceHash: 'ws-m', conversationId: 'cm-u', signalType: 'inject_outcome', target: 'ui_craft', fingerprint: 'edited' }
    ],
    { dataDir: mixedDir, now: tBase }
  );

  const expectedMixed = {
    totalInjects: 4,
    editedCount: 1,
    noEditCount: 2,
    pendingCount: 1,
    adoptionRatePct: 33.3,
    lastInjectAt: tBase + 9000
  };
  assert.deepEqual(getScultaInjectStats({ dataDir: mixedDir }), expectedMixed);
  assert.deepEqual(
    buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings, dataDir: mixedDir }).scultaInjectStats,
    expectedMixed
  );

  // 6) 0 edited 且有 no_edit -> adoptionRatePct 为数值 0（而非 null）
  const zeroAdoptDir = makeTempDir('tg-sculta-zero-adopt-');
  insertFrictionSignals(
    [
      { uid: 'za-inj-1', ts: tBase, workspaceHash: 'ws-za', conversationId: 'cz-1', signalType: 'inject', target: 'sculta_3d', processed: 1 },
      { uid: 'za-out-1', ts: tBase + 1000, workspaceHash: 'ws-za', conversationId: 'cz-1', signalType: 'inject_outcome', target: 'sculta_3d', fingerprint: 'no_edit' },
      { uid: 'za-out-2', ts: tBase + 2000, workspaceHash: 'ws-za', conversationId: 'cz-2', signalType: 'inject_outcome', target: 'sculta3d', fingerprint: 'no_edit' }
    ],
    { dataDir: zeroAdoptDir, now: tBase }
  );
  assert.deepEqual(getScultaInjectStats({ dataDir: zeroAdoptDir }), {
    totalInjects: 1,
    editedCount: 0,
    noEditCount: 2,
    pendingCount: 0,
    adoptionRatePct: 0,
    lastInjectAt: tBase
  });

  // 7) 损坏库 Fail-Open 返回零值不抛错
  const corruptDir = makeTempDir('tg-sculta-corrupt-');
  mkdirSync(join(corruptDir, 'db'), { recursive: true });
  writeFileSync(getEvolutionDbPath(corruptDir), 'not-a-valid-sqlite-database', 'utf8');
  assert.deepEqual(getScultaInjectStats({ dataDir: corruptDir }), ZERO_STATS);
  assert.deepEqual(
    buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings, dataDir: corruptDir }).scultaInjectStats,
    ZERO_STATS
  );
});
