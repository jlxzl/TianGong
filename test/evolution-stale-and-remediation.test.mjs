import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { writeGenerationFixture } from './helpers/protobuf-fixture.mjs';
import {
  DIRTY_DATA_REMEDIATION_META_KEY,
  runEvolutionDirtyDataRemediation
} from '../src/core/evolution-dirty-data-remediation.mjs';
import {
  attachEvolutionRun,
  failEvolutionRun,
  getEvolutionReport,
  importEvolutionReport,
  startEvolutionRun
} from '../src/core/evolution-reports.mjs';
import { expireStaleEvolutionRuns } from '../src/core/evolution-scheduler.mjs';
import {
  acquireExclusiveLock,
  createInboxProposal,
  getEvolutionSummary,
  insertFrictionSignals,
  openEvolutionDb,
  recordWorkspaceMeta,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import {
  getProjectsMemoryRoot,
  resolveTiangongHomeForData,
  updateTiangongConfig
} from '../src/core/tiangong-home.mjs';
import { isEphemeralWorkspacePath, workspaceHash } from '../src/core/workspace-key.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { evaluateDailyReviewStopGate } from '../src/modules/quota-guard/daily-review-guard.mjs';
import {
  activeEvolveProposalPath,
  blockedEvolveProposalPath,
  confirmedProposalPath,
  hasBlockedFinalReply,
  readBlockedEvolveAttachment
} from '../src/core/evolve-proposal-exemption.mjs';
import {
  analyzeCurrentTurnVerification,
  evaluateLiveVerificationStopGate
} from '../src/modules/quota-guard/live-verification-guard.mjs';

const BASE_NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const CLI_PATH = 'C:/tiangong/dist/evolution-cli.mjs';

function makeEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-stale-rem-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'ag_root');
  const wsDir = join(root, 'project-a');
  for (const d of [dataDir, appDataDir, wsDir]) mkdirSync(d, { recursive: true });
  const tiangongHome = resolveTiangongHomeForData(dataDir);
  mkdirSync(tiangongHome, { recursive: true });
  const hostDbPath = join(appDataDir, 'conversation_summaries.db');
  const db = new DatabaseSync(hostDbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      killed INTEGER DEFAULT 0,
      status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      not_fully_idle INTEGER DEFAULT 0,
      project_id TEXT DEFAULT ''
    );
  `);
  db.close();
  return { root, dataDir, appDataDir, wsDir, tiangongHome, hostDbPath };
}

function setConvSummary(hostDbPath, { conversationId, killed = 0, status = 'CASCADE_RUN_STATUS_IDLE', notFullyIdle = 0, projectId = '' }) {
  const db = new DatabaseSync(hostDbPath);
  try {
    db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
      .run(conversationId, killed, status, notFullyIdle, projectId);
  } finally {
    db.close();
  }
}

function writeTranscript(appDataDir, conversationId, entries, fileName = 'transcript_full.jsonl') {
  const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, fileName);
  writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return file;
}

function startBoundRun(env, { runDirName, conversationId, projectId, now = BASE_NOW, automatic = true }) {
  const wsHash = workspaceHash(env.wsDir);
  insertFrictionSignals([{
    uid: `sig-${runDirName}`,
    ts: now - 5000,
    workspaceHash: wsHash,
    conversationId: 'src-conv-1',
    signalType: 'user_feedback',
    target: '',
    fingerprint: '',
    payload: { category: 'instruction' }
  }], { dataDir: env.dataDir, now });
  const db = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  const sigId = db.prepare('SELECT id FROM friction_signals WHERE uid = ?').get(`sig-${runDirName}`).id;
  db.close();
  const runDir = join(getEvolveRunsRoot({ dataDir: env.dataDir }), runDirName);
  mkdirSync(runDir, { recursive: true });
  const started = startEvolutionRun({
    dataDir: env.dataDir,
    now,
    kind: 'semantic',
    workspaceHash: wsHash,
    runDir,
    projectId,
    automatic,
    topics: [{
      topicKey: 'user_feedback:instruction',
      workspaceHash: wsHash,
      allowedTargets: ['memory_private'],
      memoryIds: [],
      signalIds: [sigId],
      eventIds: [],
      snapshot: { category: 'instruction' }
    }]
  });
  assert.equal(started.ok, true, started.error || started.reason);
  const attached = attachEvolutionRun({
    dataDir: env.dataDir,
    now,
    runId: started.runId,
    conversationId
  });
  assert.equal(attached.ok, true, attached.error || attached.reason);
  return { runId: started.runId, runDir, wsHash, sigId };
}

test('僵死 running 回合提前回收：session_killed / session_blocked / session_idle_timeout', t => {
  const env = makeEnv(t);
  const projectId = 'evolve-proj-1';
  assert.ok(updateTiangongConfig({ evolve: { projectId } }, { tiangongHome: env.tiangongHome }).ok);

  // 1) 被手动终止（killed=1）：满 1 分钟回收为 session_killed
  const r1 = startBoundRun(env, { runDirName: '20261219-100000-r1', conversationId: 'conv-killed-1', projectId, now: BASE_NOW });
  setConvSummary(env.hostDbPath, { conversationId: 'conv-killed-1', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  const res1 = expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 90_000 });
  assert.equal(res1.stopped, false);
  assert.equal(res1.recovered.length, 1);
  assert.equal(getEvolutionReport({ dataDir: env.dataDir, runId: r1.runId }).report.summary.reason, 'session_killed');

  // 2) 导入失败回报 BLOCKED（类似 model_unverified / invalid_proposal）：由真实 importEvolutionReport 落盘 ::evolveImportFailed，
  // 未满 2 分钟不回收，满 2 分钟回收为 session_blocked（含毫秒失败时间与秒级转录时间同秒对齐）
  const r2 = startBoundRun(env, { runDirName: '20261219-100500-r2', conversationId: 'conv-blocked-2', projectId, now: BASE_NOW });
  const r2Prop = join(r2.runDir, 'proposals.json');
  writeFileSync(r2Prop, JSON.stringify({ runId: r2.runId, decisions: [], proposals: [] }), 'utf8');
  const failR2 = importEvolutionReport({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW + 12_750,
    runId: r2.runId,
    file: r2Prop
  });
  assert.equal(failR2.ok, false);
  assert.equal(failR2.reason, 'model_unverified');
  assert.equal(readBlockedEvolveAttachment('conv-blocked-2', projectId, { dataDir: env.dataDir, now: BASE_NOW + 13_000 }, { expectedRunId: r2.runId })?.reason, 'model_unverified');
  setConvSummary(env.hostDbPath, { conversationId: 'conv-blocked-2', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  // 毫秒级 ts 早于 failed.ts(BASE_NOW+12750) 250ms 不得误放行（防毫秒精度放宽）
  writeTranscript(env.appDataDir, 'conv-blocked-2', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r2.runId}`, ts: BASE_NOW },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 12_500, content: `\`BLOCKED\`：runId=${r2.runId} 导入失败返回 model_unverified，未执行 mark-reviewed。` }
  ]);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 }).recovered.length, 0);
  // 真实 AG 秒级 ISO created_at 与 failed.ts(BASE_NOW+12750) 同秒对齐
  writeTranscript(env.appDataDir, 'conv-blocked-2', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r2.runId}`, created_at: new Date(BASE_NOW).toISOString().replace(/\.\d+Z$/, 'Z') },
    { type: 'PLANNER_RESPONSE', created_at: new Date(BASE_NOW + 12_000).toISOString().replace(/\.\d+Z$/, 'Z'), content: `\`BLOCKED\`：runId=${r2.runId} 导入失败返回 model_unverified，未执行 mark-reviewed。` }
  ]);
  // 1 分钟仍在冷静期，不回收
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 75_000 }).recovered.length, 0);
  // 子代理未完全空闲时不回收
  setConvSummary(env.hostDbPath, { conversationId: 'conv-blocked-2', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 1, projectId });
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 }).recovered.length, 0);
  // 恢复完全空闲且满 2 分钟 → 回收为 session_blocked，并同步清空 ::evolveImportFailed
  setConvSummary(env.hostDbPath, { conversationId: 'conv-blocked-2', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  const res2 = expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 });
  assert.equal(res2.stopped, false);
  assert.equal(getEvolutionReport({ dataDir: env.dataDir, runId: r2.runId }).report.summary.reason, 'session_blocked');
  assert.equal(readBlockedEvolveAttachment('conv-blocked-2', projectId, { dataDir: env.dataDir, now: BASE_NOW + 185_000 }), null);

  // 3) 自动回合长时间彻底空闲未提交（30 分钟）：10 分钟保持 running，30 分钟回收为 session_idle_timeout
  const r3 = startBoundRun(env, { runDirName: '20261219-101000-r3', conversationId: 'conv-idle-3', projectId, now: BASE_NOW, automatic: true });
  setConvSummary(env.hostDbPath, { conversationId: 'conv-idle-3', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  writeTranscript(env.appDataDir, 'conv-idle-3', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r3.runId}`, ts: BASE_NOW },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 5000, content: '已整理完草稿，暂未提交。' }
  ]);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 10 * 60_000 }).recovered.length, 0);
  const res3 = expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 31 * 60_000 });
  assert.equal(res3.recovered.length, 1);
  assert.equal(getEvolutionReport({ dataDir: env.dataDir, runId: r3.runId }).report.summary.reason, 'session_idle_timeout');

  // 4) 反向保护：手动会话空闲 40 分钟、无 exit_code 读证据含 "ok":false、截断条目均不得误回收
  const r4 = startBoundRun(env, { runDirName: '20261219-102000-r4', conversationId: 'conv-manual-4', projectId, now: BASE_NOW, automatic: false });
  setConvSummary(env.hostDbPath, { conversationId: 'conv-manual-4', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  writeTranscript(env.appDataDir, 'conv-manual-4', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r4.runId}`, ts: BASE_NOW },
    { type: 'GENERIC', ts: BASE_NOW + 2000, content: '{"ok":false,"reason":"model_unverified"}' },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 5000, content: `runId=${r4.runId} status was not blocked, still reviewing.` }
  ]);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 45 * 60_000 }).recovered.length, 0);
  assert.equal(getEvolutionReport({ dataDir: env.dataDir, runId: r4.runId }).report.status, 'running');

  const r5 = startBoundRun(env, { runDirName: '20261219-103000-r5', conversationId: 'conv-trunc-5', projectId, now: BASE_NOW, automatic: true });
  setConvSummary(env.hostDbPath, { conversationId: 'conv-trunc-5', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  writeTranscript(env.appDataDir, 'conv-trunc-5', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r5.runId}`, ts: BASE_NOW },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 5000, content: '思考中', truncated_fields: ['tool_calls'] }
  ]);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 45 * 60_000 }).recovered.length, 0);

  // 5) 严格反伪造与反误回收：无真实 CLI 失败回执、传错 --file、失败后修改磁盘原件、转录截断均不得误回收为 session_blocked
  const r6 = startBoundRun(env, { runDirName: '20261219-103500-r6', conversationId: 'conv-spoof-6', projectId, now: BASE_NOW, automatic: false });
  const r6Prop = join(r6.runDir, 'proposals.json');
  writeFileSync(r6Prop, JSON.stringify({ runId: r6.runId, decisions: [], proposals: [] }), 'utf8');
  setConvSummary(env.hostDbPath, { conversationId: 'conv-spoof-6', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  // (a) 仅在转录正文/伪造命令输出写 {"ok":false} + BLOCKED，未触发真实 CLI 失败回执 → 绝不回收
  writeTranscript(env.appDataDir, 'conv-spoof-6', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r6.runId}`, ts: BASE_NOW },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 1000, tool_calls: [{ name: 'run_command', args: { CommandLine: `echo '{"ok":false,"reason":"model_unverified"}'` } }] },
    { type: 'GENERIC', exit_code: 1, ts: BASE_NOW + 2000, content: '{"ok":false,"reason":"model_unverified"}' },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 3000, content: `BLOCKED: runId=${r6.runId}` }
  ]);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 }).recovered.length, 0);

  // (b) 向 importEvolutionReport 传非本轮 proposals.json 的假 --file → 不得写入 ::evolveImportFailed
  const otherFile = join(r6.runDir, 'other.json');
  writeFileSync(otherFile, '{}', 'utf8');
  assert.equal(importEvolutionReport({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 2500, runId: r6.runId, file: otherFile }).ok, false);
  assert.equal(readBlockedEvolveAttachment('conv-spoof-6', projectId, { dataDir: env.dataDir, now: BASE_NOW + 3000 }), null);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 }).recovered.length, 0);

  // (c) 真实失败后，若前序条目有 truncated_fields 或最终回复仍带工具调用 → 不回收
  assert.equal(importEvolutionReport({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 2500, runId: r6.runId, file: r6Prop }).ok, false);
  writeTranscript(env.appDataDir, 'conv-spoof-6', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r6.runId}`, ts: BASE_NOW },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 2000, truncated_fields: ['content'], content: '' },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 3000, content: `BLOCKED: runId=${r6.runId}` }
  ]);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 }).recovered.length, 0);

  // (d) 真实失败后，若磁盘上的 proposals.json 被改写（即使改写回不同内容或同结构新版本）→ 指纹立即失配，绝不回收
  writeTranscript(env.appDataDir, 'conv-spoof-6', [
    { type: 'USER_INPUT', content: `执行 semantic runId=${r6.runId}`, ts: BASE_NOW },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW + 3000, content: `BLOCKED: runId=${r6.runId}` }
  ]);
  writeFileSync(r6Prop, JSON.stringify({ runId: r6.runId, decisions: [], proposals: [], edited: true }), 'utf8');
  assert.equal(readBlockedEvolveAttachment('conv-spoof-6', projectId, { dataDir: env.dataDir, now: BASE_NOW + 180_000 }), null);
  assert.equal(expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 180_000 }).recovered.length, 0);
});

test('Stop 门禁豁免演进专用工作区受管 proposals.json（实机验证与导入受阻审查均免误拦，混写/非专用项目仍拦）', t => {
  const env = makeEnv(t);
  const projectId = 'evolve-proj-gate';
  const cid = 'conv-evolve-gate-1';
  assert.ok(updateTiangongConfig({ evolve: { projectId } }, { tiangongHome: env.tiangongHome }).ok);

  const r = startBoundRun(env, { runDirName: '20261219-110000-gate', conversationId: cid, projectId, now: BASE_NOW });
  const propFile = join(r.runDir, 'proposals.json');
  const propContent = JSON.stringify({
    runId: r.runId,
    decisions: [{ topicKey: 'user_feedback:instruction', verdict: 'discarded', reason: '单次偶发' }],
    proposals: []
  }, null, 2) + '\n' + ' '.repeat(2) + '\n'.repeat(80);
  writeFileSync(propFile, propContent, 'utf8');

  // 提交前 confirmedProposalPath 仍保持空串，activeEvolveProposalPath 仅在专用项目下凭 ::evolveAttached 认领（显式传 now）
  const probeCtx = { dataDir: env.dataDir, now: BASE_NOW + 5000 };
  assert.equal(confirmedProposalPath(cid, projectId, probeCtx), '');
  assert.equal(activeEvolveProposalPath(cid, projectId, probeCtx), propFile);
  assert.equal(activeEvolveProposalPath(cid, 'other-project', probeCtx), '');

  // 硬链接攻击与 UTF-8 BOM 必须拒绝
  linkSync(propFile, propFile + '.hardlink');
  assert.equal(activeEvolveProposalPath(cid, projectId, probeCtx), '');
  rmSync(propFile + '.hardlink');
  writeFileSync(propFile, '\uFEFF' + propContent, 'utf8');
  assert.equal(activeEvolveProposalPath(cid, projectId, probeCtx), '');
  writeFileSync(propFile, propContent, 'utf8');
  assert.equal(activeEvolveProposalPath(cid, projectId, probeCtx), propFile);

  const relPropPath = 'evolve-runs/20261219-110000-gate/proposals.json';
  const settings = loadSettings({ dataDir: env.dataDir });
  const getHierarchy = () => ({ self: { projectId, isChild: false, isAutomation: false } });
  const ctx = { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 10_000 };

  // 场景 B：尚未真正执行 import-proposals（即使回复写 BLOCKED）时，daily-review 仍拦截（防偷懒跳过提交）
  const tSkipImport = writeTranscript(env.appDataDir, cid, [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(BASE_NOW).toISOString(), content: `runId=${r.runId}` },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 1000).toISOString(),
      tool_calls: [{ name: 'write_file', args: { Path: relPropPath, Content: propContent } }]
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 2000).toISOString(),
      content: 'BLOCKED：伪造导入失败（实际从未运行 import-proposals）。'
    }
  ], 'transcript.jsonl');
  const skipPayload = { conversationId: cid, transcriptPath: tSkipImport, cwd: env.tiangongHome, workspaceRoot: env.tiangongHome };
  assert.equal(blockedEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 5000 }), '');
  assert.equal(evaluateDailyReviewStopGate(skipPayload, ctx, { getHierarchy })?.decision, 'continue');
  // 实机验证对受管 proposals.json 依然豁免（proposals.json 非可执行源码）
  assert.equal(evaluateLiveVerificationStopGate(skipPayload, ctx, { getHierarchy }), null);

  // 场景 A：真实调用 importEvolutionReport 失败（model_unverified）落盘 ::evolveImportFailed 且原件指纹未变 + 回复 BLOCKED → 双门禁放行
  const failedAttempt = importEvolutionReport({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW + 8000,
    runId: r.runId,
    file: propFile
  });
  assert.equal(failedAttempt.ok, false);
  assert.equal(failedAttempt.reason, 'model_unverified');
  assert.equal(blockedEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 10_000 }), propFile);
  assert.equal(blockedEvolveProposalPath(cid, 'other-project', { dataDir: env.dataDir, now: BASE_NOW + 10_000 }), '');

  const tBlocked = writeTranscript(env.appDataDir, cid, [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(BASE_NOW).toISOString(), content: `runId=${r.runId}` },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 1000).toISOString(),
      tool_calls: [{ name: 'write_file', args: { Path: relPropPath, Content: propContent } }]
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 9000).toISOString(),
      content: '`BLOCKED`：导入返回 model_unverified，未执行 mark-reviewed。'
    }
  ], 'transcript.jsonl');
  const payload = { conversationId: cid, transcriptPath: tBlocked, cwd: env.tiangongHome, workspaceRoot: env.tiangongHome };
  assert.equal(evaluateLiveVerificationStopGate(payload, ctx, { getHierarchy }), null);
  assert.equal(evaluateDailyReviewStopGate(payload, ctx, { getHierarchy }), null);

  // 场景 A2：若失败后磁盘原件被改写（即使内容相似），原件指纹立即失配 → daily-review 必须重新拦截
  writeFileSync(propFile, propContent + ' ', 'utf8');
  assert.equal(blockedEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 11_000 }), '');
  const tAfterRewrite = writeTranscript(env.appDataDir, cid, [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(BASE_NOW).toISOString(), content: `runId=${r.runId}` },
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 10_500).toISOString(),
      tool_calls: [{ name: 'write_file', args: { Path: relPropPath, Content: propContent + ' ' } }]
    },
    {
      step_index: 11,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 11_000).toISOString(),
      content: 'BLOCKED: model_unverified'
    }
  ], 'transcript.jsonl');
  assert.equal(
    evaluateDailyReviewStopGate({ conversationId: cid, transcriptPath: tAfterRewrite, cwd: env.tiangongHome, workspaceRoot: env.tiangongHome }, { ...ctx, now: BASE_NOW + 11_500 }, { getHierarchy })?.decision,
    'continue'
  );

  // 场景 A3：畸形 JSON（invalid_file）同样支持绑定原件原始字节指纹，实机与审查双门禁在 BLOCKED 终态放行；一旦改写立即失效
  writeFileSync(propFile, '{ invalid json\n' + ' '.repeat(2) + '\n'.repeat(80), 'utf8');
  const badJsonFail = importEvolutionReport({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW + 12_000,
    runId: r.runId,
    file: propFile
  });
  assert.equal(badJsonFail.ok, false);
  assert.equal(badJsonFail.reason, 'invalid_file');
  assert.equal(activeEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 12_500 }), '');
  assert.equal(blockedEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 12_500 }), propFile);
  assert.equal(evaluateLiveVerificationStopGate(payload, { ...ctx, now: BASE_NOW + 12_500 }, { getHierarchy }), null);
  assert.equal(evaluateDailyReviewStopGate(payload, { ...ctx, now: BASE_NOW + 12_500 }, { getHierarchy }), null);
  // hasBlockedFinalReply 对截断/带工具调用/非阻塞正文/否定已修复语境均拒绝
  assert.equal(hasBlockedFinalReply([{ type: 'PLANNER_RESPONSE', content: 'BLOCKED', truncated_fields: ['content'] }]), false);
  assert.equal(hasBlockedFinalReply([{ type: 'PLANNER_RESPONSE', content: 'BLOCKED', tool_calls: [{ name: 'read_file' }] }]), false);
  assert.equal(hasBlockedFinalReply([{ type: 'PLANNER_RESPONSE', content: '普通完成回复' }]), false);
  assert.equal(hasBlockedFinalReply([{ type: 'PLANNER_RESPONSE', content: '未发现 BLOCKED 项，一切正常。' }]), false);
  assert.equal(hasBlockedFinalReply([{ type: 'PLANNER_RESPONSE', content: '已修复之前的导入失败问题。' }]), false);
  // live-verification-guard 同样校验 hasBlockedFinalReply（普通回复在畸形 JSON 下不得仅靠 ::evolveImportFailed 豁免）
  const tNonBlocked = writeTranscript(env.appDataDir, cid, [
    { step_index: 20, type: 'USER_INPUT', created_at: new Date(BASE_NOW).toISOString(), content: `runId=${r.runId}` },
    { step_index: 21, type: 'PLANNER_RESPONSE', created_at: new Date(BASE_NOW + 1000).toISOString(), tool_calls: [{ name: 'write_file', args: { Path: relPropPath, Content: '{ invalid json' } }] },
    { step_index: 22, type: 'PLANNER_RESPONSE', created_at: new Date(BASE_NOW + 12_600).toISOString(), content: '任务已完成，无异常。' }
  ], 'transcript.jsonl');
  assert.equal(
    evaluateLiveVerificationStopGate({ conversationId: cid, transcriptPath: tNonBlocked, cwd: env.tiangongHome, workspaceRoot: env.tiangongHome }, { ...ctx, now: BASE_NOW + 12_700 }, { getHierarchy })?.decision,
    'continue'
  );
  // 恢复合法 proposals.json 供后续场景 D 正式导入
  writeFileSync(propFile, propContent, 'utf8');
  assert.equal(blockedEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 13_000 }), '');

  // 场景 C：混写业务源码文件时，实机验证与日常审查门禁仍必须拦截（模拟非临时目录源码路径）
  const mixedAnalysis = analyzeCurrentTurnVerification([
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(BASE_NOW + 1000).toISOString(),
      tool_calls: [
        { name: 'write_file', args: { Path: relPropPath, Content: propContent } },
        { name: 'write_file', args: { Path: 'src/app.mjs', Content: 'export const x = 1;\n' } }
      ]
    }
  ], { proposalPath: propFile, workspaceRoots: [env.tiangongHome] });
  assert.equal(mixedAnalysis.hasSubstantiveWrite, true);

  // 场景 D：正式导入成功后，confirmedProposalPath 生效且实机/审查双门禁均豁免；随后若篡改文件则禁止回退 activeEvolveProposalPath
  writeGenerationFixture(env.appDataDir, cid, ['gemini-4-neon-xhigh']);
  const submitted = importEvolutionReport({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW + 20_000,
    runId: r.runId,
    file: propFile
  });
  assert.equal(submitted.ok, true);
  assert.equal(confirmedProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 25_000 }), propFile);
  assert.equal(activeEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 25_000 }), '');
  assert.equal(evaluateLiveVerificationStopGate(skipPayload, { ...ctx, now: BASE_NOW + 25_000 }, { getHierarchy }), null);
  assert.equal(evaluateDailyReviewStopGate(skipPayload, { ...ctx, now: BASE_NOW + 25_000 }, { getHierarchy }), null);

  // 提交后篡改 proposals.json（即使保留原 runId）：confirmed、active、blocked 三者齐齐失配，不可绕过门禁
  writeFileSync(propFile, propContent.replace('单次偶发', '事后篡改'), 'utf8');
  assert.equal(confirmedProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 26_000 }), '');
  assert.equal(activeEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 26_000 }), '');
  assert.equal(blockedEvolveProposalPath(cid, projectId, { dataDir: env.dataDir, now: BASE_NOW + 26_000 }), '');

  // 场景 E：failEvolutionRun 标失败后，::evolveAttached 与 ::evolveImportFailed 立即双双失效
  const cidFail = 'conv-evolve-fail-2';
  const rFail = startBoundRun(env, { runDirName: '20261219-111000-fail', conversationId: cidFail, projectId, now: BASE_NOW });
  const failPropFile = join(rFail.runDir, 'proposals.json');
  writeFileSync(failPropFile, JSON.stringify({ runId: rFail.runId, decisions: [], proposals: [] }), 'utf8');
  assert.equal(importEvolutionReport({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 500, runId: rFail.runId, file: failPropFile }).ok, false);
  assert.equal(activeEvolveProposalPath(cidFail, projectId, { dataDir: env.dataDir, now: BASE_NOW + 1000 }), failPropFile);
  assert.equal(blockedEvolveProposalPath(cidFail, projectId, { dataDir: env.dataDir, now: BASE_NOW + 1000 }), failPropFile);
  assert.equal(failEvolutionRun({ dataDir: env.dataDir, now: BASE_NOW + 2000, runId: rFail.runId, reason: 'session_blocked' }).ok, true);
  assert.equal(activeEvolveProposalPath(cidFail, projectId, { dataDir: env.dataDir, now: BASE_NOW + 3000 }), '');
  assert.equal(blockedEvolveProposalPath(cidFail, projectId, { dataDir: env.dataDir, now: BASE_NOW + 3000 }), '');
});

test('用户端脏数据自动修正程序：回收停滞回合、清理死目录/临时目录与合成夹具信号，零误伤真实资产且幂等', t => {
  const env = makeEnv(t);
  const projectId = 'evolve-proj-rem';
  assert.ok(updateTiangongConfig({ evolve: { projectId } }, { tiangongHome: env.tiangongHome }).ok);

  // 1) 构造 1 个卡在 running 的历史回合 + 滞留 busy 状态（由真实 importEvolutionReport 落盘 ::evolveImportFailed）
  const stuck = startBoundRun(env, { runDirName: '20261219-050000-stuck', conversationId: 'conv-stuck-1', projectId, now: BASE_NOW - 10 * 60_000 });
  const stuckProp = join(stuck.runDir, 'proposals.json');
  writeFileSync(stuckProp, JSON.stringify({ runId: stuck.runId, decisions: [], proposals: [] }), 'utf8');
  assert.equal(importEvolutionReport({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW - 9 * 60_000,
    runId: stuck.runId,
    file: stuckProp
  }).ok, false);
  setConvSummary(env.hostDbPath, { conversationId: 'conv-stuck-1', killed: 0, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  writeTranscript(env.appDataDir, 'conv-stuck-1', [
    { type: 'USER_INPUT', content: `runId=${stuck.runId}`, ts: BASE_NOW - 10 * 60_000 },
    { type: 'PLANNER_RESPONSE', ts: BASE_NOW - 8 * 60_000, content: `\`BLOCKED\`：runId=${stuck.runId} 导入失败 model_unverified` }
  ]);
  const dbWrite = openEvolutionDb({ dataDir: env.dataDir });
  dbWrite.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
    .run('evolution_schedule_status', JSON.stringify({ reason: 'busy', ts: BASE_NOW - 60_000 }));
  dbWrite.close();

  // 2) 构造 1 个已删除的临时工作区（0 记忆、0 提案、0 回合，仅含 workspace.json + 自动生成的空 MEMORY.md）
  const deadWs = join(env.root, 'deleted-scratch-ws');
  mkdirSync(deadWs, { recursive: true });
  const deadHash = workspaceHash(deadWs);
  recordWorkspaceMeta(deadHash, { workspaceRoot: deadWs, dataDir: env.dataDir, now: BASE_NOW });
  const deadProjectDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `deleted-scratch-ws-${deadHash.slice(0, 8)}`);
  writeFileSync(join(deadProjectDir, 'MEMORY.md'), '# deleted-scratch-ws 项目记忆索引\n\n<!-- 由天工自动生成：编辑记忆请改对应文件或用 memory_update，不要手工改本索引 -->\n\n（暂无记忆）\n', 'utf8');
  insertFrictionSignals([{
    uid: 'dead-sig-1',
    ts: BASE_NOW - 3600_000,
    workspaceHash: deadHash,
    conversationId: '11111111-1111-4111-8111-111111111111',
    signalType: 'cmd_fail',
    target: 'node test',
    fingerprint: 'fp-dead',
    payload: {}
  }], { dataDir: env.dataDir, now: BASE_NOW });
  rmSync(deadWs, { recursive: true, force: true });

  // 2b) 仅含全局记忆被动 delivered 事件的已删空目录必须仍可清理（且保留全局 memory_events 记录）；含 signalId 归因引用的已删目录必须保留
  const globalMem = upsertProjectMemory({
    workspaceHash: '',
    scope: 'global',
    category: 'lesson',
    title: '全局测试记忆',
    guidance: '保留送达记录'
  }, { dataDir: env.dataDir, now: BASE_NOW });
  assert.ok(globalMem?.id > 0);
  const attributedDeadWs = join(env.root, 'deleted-attributed-ws');
  mkdirSync(attributedDeadWs, { recursive: true });
  const attributedDeadHash = workspaceHash(attributedDeadWs);
  recordWorkspaceMeta(attributedDeadHash, { workspaceRoot: attributedDeadWs, dataDir: env.dataDir, now: BASE_NOW });
  const attributedDeadDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `deleted-attributed-ws-${attributedDeadHash.slice(0, 8)}`);
  // 2c) 另构造：已硬删记忆残留 $.signalId 账本的已删目录、全局记忆 used + $.deliverySignalId 的已删目录（均必须保护！）
  const orphanLedgerWs = join(env.root, 'deleted-orphan-ledger-ws');
  const deliveryRefWs = join(env.root, 'deleted-delivery-ref-ws');
  for (const d of [orphanLedgerWs, deliveryRefWs]) mkdirSync(d, { recursive: true });
  const orphanLedgerHash = workspaceHash(orphanLedgerWs);
  const deliveryRefHash = workspaceHash(deliveryRefWs);
  recordWorkspaceMeta(orphanLedgerHash, { workspaceRoot: orphanLedgerWs, dataDir: env.dataDir, now: BASE_NOW });
  recordWorkspaceMeta(deliveryRefHash, { workspaceRoot: deliveryRefWs, dataDir: env.dataDir, now: BASE_NOW });
  const orphanLedgerDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `deleted-orphan-ledger-ws-${orphanLedgerHash.slice(0, 8)}`);
  const deliveryRefDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `deleted-delivery-ref-ws-${deliveryRefHash.slice(0, 8)}`);
  insertFrictionSignals([
    { uid: 'attributed-dead-sig-1', ts: BASE_NOW - 3600_000, workspaceHash: attributedDeadHash, conversationId: '55555555-5555-4555-8555-555555555555', signalType: 'cmd_fail', target: 'node attr', fingerprint: 'fp-attr', payload: {} },
    { uid: 'orphan-ledger-sig-1', ts: BASE_NOW - 3600_000, workspaceHash: orphanLedgerHash, conversationId: '66666666-6666-4666-8666-666666666666', signalType: 'cmd_fail', target: 'node orph', fingerprint: 'fp-orph', payload: {} },
    { uid: 'delivery-ref-sig-1', ts: BASE_NOW - 3600_000, workspaceHash: deliveryRefHash, conversationId: '77777777-7777-4777-8777-777777777777', signalType: 'memory_hit', target: 'hit', fingerprint: 'fp-hit', payload: {} },
    // 未登记合成信号：一条对应仅含被动 delivered 的哈希（可清），一条对应含 signalId 归因事件的哈希（必须保留）
    { uid: 'sample-8', ts: BASE_NOW - 5000, workspaceHash: 'aaaa1111bbbb2222', conversationId: 'sample-8', signalType: 'user_feedback', target: '', payload: { category: 'instruction' } },
    { uid: 'sample-9', ts: BASE_NOW - 5000, workspaceHash: 'cccc3333dddd4444', conversationId: 'sample-9', signalType: 'user_feedback', target: '', payload: { category: 'instruction' } }
  ], { dataDir: env.dataDir, now: BASE_NOW });
  const evDb = openEvolutionDb({ dataDir: env.dataDir });
  try {
    const attrSigId = evDb.prepare("SELECT id FROM friction_signals WHERE uid='attributed-dead-sig-1'").get().id;
    const orphanSigId = evDb.prepare("SELECT id FROM friction_signals WHERE uid='orphan-ledger-sig-1'").get().id;
    const deliverySigId = evDb.prepare("SELECT id FROM friction_signals WHERE uid='delivery-ref-sig-1'").get().id;
    const sample9Id = evDb.prepare("SELECT id FROM friction_signals WHERE uid='sample-9'").get().id;
    // deadWs 仅有一条被动全局 delivered 事件 → 不阻塞清理，且该 memory_events 行不被删除
    evDb.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(globalMem.id, 'delivered', BASE_NOW - 3500_000, '11111111-1111-4111-8111-111111111111', deadHash, 'context_reminder', '{"tokens":100}');
    // attributedDeadWs 有一条关联有效全局记忆且含 signalId 的 missed 归因事件 → 必须完整保留
    evDb.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(globalMem.id, 'missed', BASE_NOW - 3500_000, '55555555-5555-4555-8555-555555555555', attributedDeadHash, 'context_reminder', JSON.stringify({ signalId: attrSigId }));
    // orphanLedgerWs 模拟硬删记忆（memory_id=99999 不在 project_memories 中）残留的 $.signalId 账本 → 必须完整保留
    evDb.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(99999, 'failed', BASE_NOW - 3500_000, '66666666-6666-4666-8666-666666666666', orphanLedgerHash, 'context_reminder', JSON.stringify({ signalId: orphanSigId }));
    // deliveryRefWs 有全局记忆 used + $.deliverySignalId 指向 memory_hit → 必须完整保留
    evDb.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(globalMem.id, 'used', BASE_NOW - 3500_000, '77777777-7777-4777-8777-777777777777', deliveryRefHash, 'context_reminder', JSON.stringify({ deliverySignalId: deliverySigId }));
    // 未登记合成信号对照：aaaa1111bbbb2222 仅有被动 delivered，cccc3333dddd4444 有 signalId 归因
    evDb.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(globalMem.id, 'delivered', BASE_NOW - 4000, 'sample-8', 'aaaa1111bbbb2222', 'context_reminder', '{"tokens":50}');
    evDb.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(globalMem.id, 'failed', BASE_NOW - 4000, 'sample-9', 'cccc3333dddd4444', 'context_reminder', JSON.stringify({ signalId: sample9Id }));
  } finally {
    evDb.close();
  }
  rmSync(attributedDeadWs, { recursive: true, force: true });
  rmSync(orphanLedgerWs, { recursive: true, force: true });
  rmSync(deliveryRefWs, { recursive: true, force: true });

  // 2d) 覆盖 event_type='delivered' 下的非法 JSON 与三类信号引用键（dispatchSignalId / signalId / deliverySignalId）均必须保护
  const deliveredGuards = [
    { name: 'delivered-dispatch', detail: '{"dispatchSignalId":101}', memId: globalMem.id },
    { name: 'delivered-signal', detail: '{"signalId":102}', memId: 99999 },
    { name: 'delivered-delivery', detail: '{"deliverySignalId":103}', memId: globalMem.id },
    { name: 'delivered-bad-json', detail: '{bad', memId: globalMem.id }
  ];
  const deliveredGuardDirs = [];
  const evDb2 = openEvolutionDb({ dataDir: env.dataDir });
  try {
    for (const g of deliveredGuards) {
      const ws = join(env.root, g.name);
      mkdirSync(ws, { recursive: true });
      const h = workspaceHash(ws);
      recordWorkspaceMeta(h, { workspaceRoot: ws, dataDir: env.dataDir, now: BASE_NOW });
      const dir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `${g.name}-${h.slice(0, 8)}`);
      insertFrictionSignals([{
        uid: `sig-${g.name}`,
        ts: BASE_NOW - 3600_000,
        workspaceHash: h,
        conversationId: '88888888-8888-4888-8888-888888888888',
        signalType: 'cmd_fail',
        target: 'node g',
        fingerprint: `fp-${g.name}`,
        payload: {}
      }], { dataDir: env.dataDir, now: BASE_NOW });
      evDb2.prepare('INSERT INTO memory_events (memory_id, event_type, ts, conversation_id, workspace_hash, channel, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(g.memId, 'delivered', BASE_NOW - 3500_000, '88888888-8888-4888-8888-888888888888', h, 'dispatch_brief', g.detail);
      rmSync(ws, { recursive: true, force: true });
      deliveredGuardDirs.push({ name: g.name, hash: h, dir });
    }
  } finally {
    evDb2.close();
  }

  // 2e) 跨工作区引用保护：全局待审提案在 evidence_json.signalIds 引用了已删空目录的信号时，绝不可删该信号与目录
  const crossRefWs = join(env.root, 'deleted-cross-ref-ws');
  mkdirSync(crossRefWs, { recursive: true });
  const crossRefHash = workspaceHash(crossRefWs);
  recordWorkspaceMeta(crossRefHash, { workspaceRoot: crossRefWs, dataDir: env.dataDir, now: BASE_NOW });
  const crossRefDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `deleted-cross-ref-ws-${crossRefHash.slice(0, 8)}`);
  insertFrictionSignals([{
    uid: 'cross-ref-sig-1',
    ts: BASE_NOW - 3600_000,
    workspaceHash: crossRefHash,
    conversationId: '99999999-9999-4999-8999-999999999999',
    signalType: 'cmd_fail',
    target: 'node cross',
    fingerprint: 'fp-cross',
    payload: {}
  }], { dataDir: env.dataDir, now: BASE_NOW });
  const crossDb = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  const crossSigId = crossDb.prepare("SELECT id FROM friction_signals WHERE uid='cross-ref-sig-1'").get().id;
  crossDb.close();
  createInboxProposal({
    workspaceHash: '',
    targetKind: 'memory_global',
    title: '全局跨区引用提案',
    rationale: '测试跨工作区信号引用保护',
    evidence: { signalIds: [crossSigId] },
    draftPayload: { guidance: '全局经验' }
  }, { dataDir: env.dataDir, now: BASE_NOW });
  rmSync(crossRefWs, { recursive: true, force: true });

  // 3) 构造 1 个已删除但拥有有效记忆的项目（必须完整保留，零误伤！）
  const protectedWs = join(env.root, 'deleted-but-has-memory');
  mkdirSync(protectedWs, { recursive: true });
  const protectedHash = workspaceHash(protectedWs);
  recordWorkspaceMeta(protectedHash, { workspaceRoot: protectedWs, dataDir: env.dataDir, now: BASE_NOW });
  const memRes = upsertProjectMemory({
    workspaceHash: protectedHash,
    scope: 'project_private',
    category: 'lesson',
    title: '重要历史记忆',
    guidance: '不可删除'
  }, { dataDir: env.dataDir, now: BASE_NOW });
  assert.ok(memRes?.id > 0);
  insertFrictionSignals([{
    uid: 'protected-sig-1',
    ts: BASE_NOW - 3600_000,
    workspaceHash: protectedHash,
    conversationId: '22222222-2222-4222-8222-222222222222',
    signalType: 'cmd_fail',
    target: 'npm build',
    fingerprint: 'fp-prot',
    payload: {}
  }], { dataDir: env.dataDir, now: BASE_NOW });
  rmSync(protectedWs, { recursive: true, force: true });

  // 4) 构造 1 个已删除但有待审提案的项目（必须保留！）
  const inboxWs = join(env.root, 'deleted-has-inbox');
  mkdirSync(inboxWs, { recursive: true });
  const inboxHash = workspaceHash(inboxWs);
  recordWorkspaceMeta(inboxHash, { workspaceRoot: inboxWs, dataDir: env.dataDir, now: BASE_NOW });
  const inboxRes = createInboxProposal({
    workspaceHash: inboxHash,
    targetKind: 'memory_private',
    title: '保留提案',
    rationale: '测试',
    draftPayload: { guidance: '内容' }
  }, { dataDir: env.dataDir, now: BASE_NOW });
  assert.ok(inboxRes?.id > 0);
  rmSync(inboxWs, { recursive: true, force: true });

  // 4b) 构造 1 个已删除但用户手工改写 MEMORY.md 标题或备注的目录（必须保留！）
  const userNoteWs = join(env.root, 'deleted-has-user-note');
  mkdirSync(userNoteWs, { recursive: true });
  const userNoteHash = workspaceHash(userNoteWs);
  recordWorkspaceMeta(userNoteHash, { workspaceRoot: userNoteWs, dataDir: env.dataDir, now: BASE_NOW });
  const userNoteDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `deleted-has-user-note-${userNoteHash.slice(0, 8)}`);
  writeFileSync(join(userNoteDir, 'MEMORY.md'), '# 用户自定义标题不可删\n\n<!-- 由天工自动生成：编辑记忆请改对应文件或用 memory_update，不要手工改本索引 -->\n\n（暂无记忆）\n', 'utf8');
  rmSync(userNoteWs, { recursive: true, force: true });

  // 4c) 构造 1 个现存的 Temp 临时工作区（0 资产），验证生产模式 cleanExistingTemp=true 可正确清理
  const liveTempWs = join(env.root, 'live-temp-scratch');
  mkdirSync(liveTempWs, { recursive: true });
  const liveTempHash = workspaceHash(liveTempWs);
  recordWorkspaceMeta(liveTempHash, { workspaceRoot: liveTempWs, dataDir: env.dataDir, now: BASE_NOW });
  const liveTempDir = join(getProjectsMemoryRoot({ tiangongHome: env.tiangongHome }), `live-temp-scratch-${liveTempHash.slice(0, 8)}`);
  insertFrictionSignals([{
    uid: 'live-temp-sig-1',
    ts: BASE_NOW - 3600_000,
    workspaceHash: liveTempHash,
    conversationId: '44444444-4444-4444-8444-444444444444',
    signalType: 'cmd_fail',
    target: 'node probe',
    fingerprint: 'fp-temp',
    payload: {}
  }], { dataDir: env.dataDir, now: BASE_NOW });

  // 5) 构造未隔离单测泄漏的合成夹具信号（sample-0..3 + s-1..2），另加 1 条真实全局记忆信号不能误删
  insertFrictionSignals([
    { uid: 'sample-0', ts: BASE_NOW - 5000, workspaceHash: '1234567890abcdef', conversationId: 'sample-0', signalType: 'user_feedback', target: '', payload: { category: 'instruction' } },
    { uid: 's-1', ts: BASE_NOW - 5000, workspaceHash: 'fedcba0987654321', conversationId: 's-1', signalType: 'user_feedback', target: '', payload: { quote: '以后每次汇报都先给结论' } },
    { uid: 'sample-3', ts: BASE_NOW - 5000, workspaceHash: '', conversationId: 'sample-3', signalType: 'user_feedback', target: '', payload: { category: 'instruction' } },
    { uid: 'real-global-1', ts: BASE_NOW - 5000, workspaceHash: '', conversationId: '33333333-3333-4333-8333-333333333333', signalType: 'user_feedback', target: '', payload: { category: 'instruction' } }
  ], { dataDir: env.dataDir, now: BASE_NOW });

  // 6) CLI 独占锁存在时必须礼让跳过且不写完成标记
  const lock = acquireExclusiveLock({ dataDir: env.dataDir, now: BASE_NOW });
  try {
    const lockedRes = runEvolutionDirtyDataRemediation({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW });
    assert.equal(lockedRes.skipped, true);
    assert.equal(lockedRes.reason, 'exclusive_lock');
  } finally {
    releaseExclusiveLock(lock);
  }

  // 6b) 宿主摘要库瞬态不可读（文件存在但损坏/被占）时：保守跳过合成信号且不写永久完成标记，待恢复后可自动补清
  const hostDbBuf = readFileSync(env.hostDbPath);
  writeFileSync(env.hostDbPath, Buffer.from('not-a-valid-sqlite-file'));
  const partialRes = runEvolutionDirtyDataRemediation({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW,
    cleanExistingTemp: true
  });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.skipped, false);
  assert.equal(partialRes.partial, true);
  assert.equal(partialRes.reason, 'partial_retry_needed');
  assert.equal(partialRes.recoveredRuns, 0);
  assert.equal(partialRes.cleanedSyntheticSignals, 0);
  // 阶段 2（含已删目录与现存 Temp 零资产目录 liveTempWs）已清理，但未写永久完成标记
  assert.equal(partialRes.cleanedProjectDirs, 2);
  assert.equal(existsSync(deadProjectDir), false);
  assert.equal(existsSync(liveTempDir), false);
  const partialDb = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  try {
    assert.equal(partialDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get(DIRTY_DATA_REMEDIATION_META_KEY), undefined);
    assert.equal(partialDb.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE uid IN ('sample-0','s-1','sample-3')").get().c, 3);
  } finally {
    partialDb.close();
  }
  // 恢复可读的宿主摘要库后，二次调用自动重试：回收僵死回合 + 补清合成信号 + 落盘永久完成标记
  writeFileSync(env.hostDbPath, hostDbBuf);

  // 7) 恢复后自动重试补清完成并写入永久幂等标记
  const res = runEvolutionDirtyDataRemediation({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: BASE_NOW + 500,
    cleanExistingTemp: true
  });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.partial, false);
  assert.equal(res.recoveredRuns, 1);
  assert.equal(res.cleanedProjectDirs, 0);
  assert.equal(res.cleanedSyntheticSignals, 4);
  assert.equal(res.cleanedSignals, 4);

  // 验证 stuck 回合已标 failed 且 busy 状态已清
  const stuckReport = getEvolutionReport({ dataDir: env.dataDir, runId: stuck.runId }).report;
  assert.equal(stuckReport.status, 'failed');
  assert.equal(stuckReport.summary.reason, 'legacy_stale_run_recovered');
  const checkDb = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  try {
    assert.equal(checkDb.prepare("SELECT value FROM schema_meta WHERE key = 'evolution_schedule_status'").get(), undefined);
    assert.ok(checkDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get(DIRTY_DATA_REMEDIATION_META_KEY)?.value);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(deadHash).c, 0);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM memory_events WHERE workspace_hash = ?').get(deadHash).c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(attributedDeadHash).c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM memory_events WHERE workspace_hash = ?').get(attributedDeadHash).c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(orphanLedgerHash).c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(deliveryRefHash).c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(crossRefHash).c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(liveTempHash).c, 0);
    assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(protectedHash).c, 1);
    assert.equal(checkDb.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE uid = 'real-global-1'").get().c, 1);
    assert.equal(checkDb.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE uid IN ('sample-0','s-1','sample-3','sample-8')").get().c, 0);
    assert.equal(checkDb.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE uid = 'sample-9'").get().c, 1);
    for (const g of deliveredGuardDirs) {
      assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM friction_signals WHERE workspace_hash = ?').get(g.hash).c, 1, `${g.name} signal must stay`);
      assert.equal(checkDb.prepare('SELECT COUNT(*) AS c FROM memory_events WHERE workspace_hash = ?').get(g.hash).c, 1, `${g.name} event must stay`);
    }
  } finally {
    checkDb.close();
  }
  assert.equal(existsSync(deadProjectDir), false);
  assert.equal(existsSync(attributedDeadDir), true);
  assert.equal(existsSync(orphanLedgerDir), true);
  assert.equal(existsSync(deliveryRefDir), true);
  for (const g of deliveredGuardDirs) {
    assert.equal(existsSync(g.dir), true, `${g.name} dir must stay`);
  }
  assert.equal(existsSync(crossRefDir), true);
  assert.equal(existsSync(liveTempDir), false);
  assert.equal(existsSync(userNoteDir), true);

  // 验证 schema_meta 幂等回执含 3 个版本日落元数据
  const receiptDb = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  try {
    const receipt = JSON.parse(receiptDb.prepare('SELECT value FROM schema_meta WHERE key = ?').get(DIRTY_DATA_REMEDIATION_META_KEY).value);
    assert.equal(receipt.sunsetAfterReleases, 3);
    assert.equal(receipt.cleanedSyntheticSignals, 4);
  } finally {
    receiptDb.close();
  }

  // 8) 二次调用必须幂等跳过
  const res2 = runEvolutionDirtyDataRemediation({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 1000 });
  assert.equal(res2.ok, true);
  assert.equal(res2.skipped, true);
  assert.equal(res2.reason, 'already_done');

  // 9) 临时路径判定单测（含路径边界、.. 折叠、Windows \\?\ 本地前缀与 UNC 保护）
  assert.equal(isEphemeralWorkspacePath('C:\\Users\\demo\\AppData\\Local\\Temp\\ledger-123'), true);
  assert.equal(isEphemeralWorkspacePath('\\\\?\\C:\\Users\\demo\\AppData\\Local\\Temp\\ledger-123'), true);
  assert.equal(isEphemeralWorkspacePath('/tmp/scratch-ws'), true);
  assert.equal(isEphemeralWorkspacePath('/private/var/folders/ab/cd/T/ws'), true);
  assert.equal(isEphemeralWorkspacePath('//tmp/project-a'), false);
  assert.equal(isEphemeralWorkspacePath('\\/tmp/project-a'), false);
  assert.equal(isEphemeralWorkspacePath('/\\tmp\\project-a'), false);
  assert.equal(isEphemeralWorkspacePath('\\\\tmp\\share\\project-a'), false);
  assert.equal(isEphemeralWorkspacePath('\\\\?\\UNC\\tmp\\share\\project-a'), false);
  assert.equal(isEphemeralWorkspacePath('/tmp/../home/user/proj'), false);
  assert.equal(isEphemeralWorkspacePath('C:\\Users\\demo\\AppData\\Local\\Temp\\..\\Documents\\real-proj'), false);
  assert.equal(isEphemeralWorkspacePath('C:/Users/demo/.gemini/antigravity/brain/abc'), true);
  assert.equal(isEphemeralWorkspacePath('C:/work/.gemini/antigravity/brainstorm'), false);
  assert.equal(isEphemeralWorkspacePath('D:/proj/.system_generated_docs'), false);
  assert.equal(isEphemeralWorkspacePath('D:/work/real-project'), false);
  assert.ok(getEvolutionSummary({ dataDir: env.dataDir }).dbExists);
});

test('脏数据修正无合成候选时：仅存在停滞回合且宿主库瞬态不可读，亦必须返回 partial=true 不写永久标记，恢复后重试回收', t => {
  const env = makeEnv(t);
  const projectId = 'evolve-proj-stage1-retry';
  assert.ok(updateTiangongConfig({ evolve: { projectId } }, { tiangongHome: env.tiangongHome }).ok);

  const stuck = startBoundRun(env, { runDirName: '20261219-060000-s1', conversationId: 'conv-s1-retry', projectId, now: BASE_NOW - 10 * 60_000 });
  setConvSummary(env.hostDbPath, { conversationId: 'conv-s1-retry', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  const savedHostDb = readFileSync(env.hostDbPath);

  // 未满 24h 时宿主机库瞬态损坏 → 阶段 1 incomplete 必须阻止写入永久完成标记且不提前标超时
  writeFileSync(env.hostDbPath, Buffer.from('corrupt-host-db'));
  const r1 = runEvolutionDirtyDataRemediation({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW });
  assert.equal(r1.ok, true);
  assert.equal(r1.skipped, false);
  assert.equal(r1.partial, true);
  assert.equal(r1.reason, 'partial_retry_needed');
  assert.equal(r1.recoveredRuns, 0);
  // 宿主库长期损坏超过 24h 后，常规调度器仍须走 report_timeout 硬超时兜底，不永久阻塞队列
  const over24h = expireStaleEvolutionRuns({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 25 * 3600_000 });
  assert.equal(over24h.incomplete, true);
  assert.equal(over24h.recovered.length, 1);
  assert.equal(over24h.recovered[0].reason, 'report_timeout');
  // 重新开一个未满 24h 的停滞回合，验证恢复宿主库后脏数据修正可正常重试回收并落盘永久标记
  const stuck2 = startBoundRun(env, { runDirName: '20261219-060500-s2', conversationId: 'conv-s2-retry', projectId, now: BASE_NOW - 10 * 60_000 });
  const check1 = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  try {
    assert.equal(check1.prepare('SELECT value FROM schema_meta WHERE key = ?').get(DIRTY_DATA_REMEDIATION_META_KEY), undefined);
  } finally {
    check1.close();
  }

  // 恢复宿主摘要库后再次运行：自动回收停滞回合并写入永久标记
  writeFileSync(env.hostDbPath, savedHostDb);
  setConvSummary(env.hostDbPath, { conversationId: 'conv-s2-retry', killed: 1, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: 0, projectId });
  const r2 = runEvolutionDirtyDataRemediation({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: BASE_NOW + 1000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, false);
  assert.equal(r2.partial, false);
  assert.equal(r2.recoveredRuns, 1);
  assert.equal(getEvolutionReport({ dataDir: env.dataDir, runId: stuck2.runId }).report.status, 'failed');
  const check2 = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
  try {
    assert.ok(check2.prepare('SELECT value FROM schema_meta WHERE key = ?').get(DIRTY_DATA_REMEDIATION_META_KEY)?.value);
  } finally {
    check2.close();
  }
});
