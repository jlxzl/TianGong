/**
 * 天工（TianGong）Hook 摩擦追加日志与确定性摩擦采集器单测
 * 覆盖：friction-log 零 SQLite 静态红线/4KB 截断/代理对安全/uid 幂等；
 *       friction-collector 的 cmd_fail / cmd_fail_then_fix / repeat_file_edit /
 *       gate_intercept / escape_hatch / memory_hit 回写 / #memory-stale /
 *       events.jsonl 增量及压缩恢复 / 超大 transcript 尾部截读 / CLI 独占锁避让。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendPendingSignal,
  computeSignalUid,
  getPendingSignalsPath
} from '../src/core/friction-log.mjs';
import { appendEvent, getEventsPath, readEvents } from '../src/core/events.mjs';
import {
  acquireExclusiveLock,
  getEvolutionDbPath,
  getPendingOffsetPath,
  insertFrictionSignals,
  listProjectMemories,
  openEvolutionDb,
  readMemoryIndex,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  collectFrictionSignalsOnce,
  extractCommandOutcome,
  extractTranscriptFrictionSignals,
  getFrictionCollectorStatePath,
  isSameCommandTarget
} from '../src/core/friction-collector.mjs';
import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import { workspaceHash as computeWorkspaceHash } from '../src/core/workspace-key.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function makeTempDir(prefix = 'tg-friction-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscriptLines(appDataDir, convId, entries) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(filePath), { recursive: true });
  const body = entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 1. friction-log.mjs 静态红线、appendPendingSignal 截断、代理对与 uid 幂等
// =============================================================================

test('friction-log: Hook 侧零 SQLite/settings 静态红线、单行 <=4KB 截断与 uid 幂等', () => {
  for (const rel of ['src/core/friction-log.mjs', 'src/core/error-fingerprint.mjs']) {
    const absPath = join(REPO_ROOT, rel);
    const bytes = readFileSync(absPath);
    assert.equal(
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      false,
      `${rel} 不得带 UTF-8 BOM`
    );
    const text = bytes.toString('utf8');
    assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${rel} 不得含 emoji`);
    assert.equal(/node:sqlite|DatabaseSync|settings\.mjs|evolution-store\.mjs/i.test(text), false, `${rel} 严禁引用数据库或配置模块`);
  }

  const dataDir = makeTempDir('tg-flog-');
  const now = Date.parse('2026-12-10T10:00:00Z');

  // uid 计算幂等与稳定性
  const uidA = computeSignalUid({
    ts: now,
    conversationId: 'conv-1',
    signalType: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'abcd1234abcd1234'
  });
  const uidB = computeSignalUid({
    ts: now,
    conversationId: 'conv-1',
    type: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'abcd1234abcd1234'
  });
  assert.equal(uidA, uidB);
  assert.match(uidA, /^[0-9a-f]{24}$/);

  // 正常写入 + 额外键收拢至 payload + __proto__ 消毒 + 循环引用与 BigInt 容错
  const circular = { label: 'loop' };
  circular.self = circular;
  const r1 = appendPendingSignal(
    {
      type: 'memory_hit',
      ts: now,
      workspaceHash: 'ws-f1',
      conversationId: 'conv-1',
      ids: [11, 22],
      big: 99n,
      circular,
      __proto__: { polluted: true }
    },
    { dataDir }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.truncated, false);
  assert.ok(r1.bytes <= 4096);

  // 超大 target + payload（含 UTF-16 代理对字符）必须截断至 <= 4096 字节且保持合法 JSON
  const surrogateToken = String.fromCodePoint(0x1f680);
  const r2 = appendPendingSignal(
    {
      signalType: 'cmd_fail',
      ts: now + 1000,
      workspaceHash: 'ws-f1',
      conversationId: 'conv-1',
      target: `cmd-${surrogateToken.repeat(900)}`,
      fingerprint: '1122334455667788',
      payload: { stack: `详情-${surrogateToken.repeat(2000)}` }
    },
    { dataDir }
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.truncated, true);
  assert.ok(r2.bytes <= 4096, `单行字节 ${r2.bytes} 不得超过 4096`);

  const lines = readFileSync(getPendingSignalsPath(dataDir), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  for (const ln of lines) {
    assert.ok(Buffer.byteLength(`${ln}\n`, 'utf8') <= 4096);
    assert.doesNotThrow(() => JSON.parse(ln), '截断后必须保持合法 JSON');
  }
  const parsedFirst = JSON.parse(lines[0]);
  assert.deepEqual(parsedFirst.payload.ids, [11, 22]);
  assert.equal(parsedFirst.payload.big, '99');
  assert.equal(parsedFirst.payload.circular.self, '[Circular]');
  assert.equal(({}).polluted, undefined);

  // 非法输入 Fail-Open 返回 ok: false
  assert.equal(appendPendingSignal(null, { dataDir }).ok, false);
  assert.equal(appendPendingSignal([], { dataDir }).ok, false);
  assert.equal(appendPendingSignal({ ts: now }, { dataDir }).ok, false);
});

// =============================================================================
// 2. friction-collector: cmd_fail / cmd_fail_then_fix / repeat_file_edit / 误报防护
// =============================================================================

test('friction-collector: cmd_fail、cmd_fail_then_fix（含跨轮增量）、repeat_file_edit 与防误报', () => {
  const dataDir = makeTempDir('tg-fc-data-');
  const appDataDir = makeTempDir('tg-fc-app-');
  const now = Date.parse('2026-12-10T12:00:00Z');

  assert.equal(isSameCommandTarget('npm test', 'npm test -- --grep foo'), true);
  assert.equal(isSameCommandTarget('npm run build', 'npm test'), false);
  assert.equal(isSameCommandTarget('dotnet build', 'git status'), false);

  const convId = 'conv-transcript-1';
  const transcriptPath = writeTranscriptLines(appDataDir, convId, [
    // 1) read_file 返回含 "error" 文本绝不误报为 cmd_fail
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 60_000).toISOString(),
      tool_calls: [{ name: 'read_file', args: { Path: '"src/core/error-fingerprint.mjs"' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now - 59_000).toISOString(),
      content: 'Error: this file source code mentions ERROR_SIGNAL_RE and failed'
    },
    // 2) run_command exit code 0（stdout 含 error 字样）绝不误报为 cmd_fail
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 55_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"rg -n error src/"' } }]
    },
    {
      step_index: 4,
      type: 'GENERIC',
      created_at: new Date(now - 54_000).toISOString(),
      content: 'Created At: 2026-12-10T12:00:00Z\nCommand exited with code 0.\nsrc/a.mjs:1: error'
    },
    // 3) 真实命令失败：dotnet build -> cmd_fail
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 50_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"dotnet build"' } }]
    },
    {
      step_index: 6,
      type: 'GENERIC',
      created_at: new Date(now - 49_000).toISOString(),
      content: 'Created At: 2026-12-10T12:00:01Z\nCommand exited with code 1.\nerror CS1002: ; expected at C:\\Users\\Alice\\proj\\Program.cs:12:5'
    },
    // 4) 中间夹杂其他成功命令 git status（不同程序，不应配对为 cmd_fail_then_fix）
    {
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 45_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"' } }]
    },
    {
      step_index: 8,
      type: 'GENERIC',
      created_at: new Date(now - 44_000).toISOString(),
      content: 'Command exited with code 0.\nnothing to commit'
    },
    // 5) 对同一文件连续编辑 4 次（混合多种编辑工具及斜杠/大小写；dryRun 不计入）-> 1 条 repeat_file_edit
    {
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 40_000).toISOString(),
      tool_calls: [
        { name: 'edit_file', args: { Path: 'D:\\repo\\src\\app.mjs' } },
        { name: 'replace_file_content', args: { TargetFile: 'D:/repo/src/app.mjs' } },
        { name: 'multi_replace_file_content', args: { TargetFile: 'D:/repo/src/app.mjs' } },
        { name: 'apply_edits', args: { dryRun: true, edits: [{ path: 'D:/repo/src/app.mjs' }] } },
        { name: 'write_file', args: { Path: 'D:/repo/src/app.mjs' } },
        { name: 'edit_file', args: { Path: 'D:/repo/src/app.mjs' } }
      ]
    }
  ]);

  // 第一轮采集：应产出 1 cmd_fail + 1 repeat_file_edit，暂无 cmd_fail_then_fix
  const res1 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { [convId]: 'ws-t1' }
  });
  assert.equal(res1.skipped, false);
  assert.equal(res1.signalsByType.cmd_fail, 1);
  assert.equal(res1.signalsByType.cmd_fail_then_fix, 0);
  assert.equal(res1.signalsByType.repeat_file_edit, 1);

  // 追加第 2 轮增量轨迹：同目标命令 dotnet build --no-restore 成功执行 -> 跨轮配对生成 cmd_fail_then_fix
  const prevRaw = readFileSync(transcriptPath, 'utf8');
  const nextEntries = [
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 10_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"dotnet build --no-restore"' } }]
    },
    {
      step_index: 11,
      type: 'GENERIC',
      created_at: new Date(now - 9_000).toISOString(),
      content: 'Command exited with code 0.\nBuild succeeded.'
    }
  ];
  writeFileSync(
    transcriptPath,
    prevRaw + nextEntries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  );

  const res2 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 5000,
    workspaceByConversation: { [convId]: 'ws-t1' }
  });
  assert.equal(res2.skipped, false);
  assert.equal(res2.signalsByType.cmd_fail, 0);
  assert.equal(res2.signalsByType.cmd_fail_then_fix, 1);
  assert.equal(res2.signalsByType.repeat_file_edit, 0, '同一文件超 4 次编辑只应记 1 条');

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT signal_type, workspace_hash, target, fingerprint, payload_json FROM friction_signals ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].signal_type, 'cmd_fail');
    assert.equal(rows[0].workspace_hash, 'ws-t1');
    assert.equal(rows[0].target, 'dotnet build');
    assert.match(rows[0].fingerprint, /^[0-9a-f]{16}$/);

    assert.equal(rows[1].signal_type, 'repeat_file_edit');
    assert.equal(JSON.parse(rows[1].payload_json).editCount, 4);

    assert.equal(rows[2].signal_type, 'cmd_fail_then_fix');
    assert.equal(rows[2].fingerprint, rows[0].fingerprint, 'cmd_fail_then_fix 必须复用对应 cmd_fail 指纹');
    const fixPayload = JSON.parse(rows[2].payload_json);
    assert.equal(fixPayload.failedCommand, 'dotnet build');
    assert.equal(fixPayload.successCommand, 'dotnet build --no-restore');
  } finally {
    db.close();
  }
});

// =============================================================================
// 3. 超大 transcript 尾部截读、24h 窗口与 maxSessions 上限
// =============================================================================

test('friction-collector: 忽略超 24h 旧会话、遵守 maxSessions 上限且仅扫超大 transcript 尾部', () => {
  const dataDir = makeTempDir('tg-fc-cap-data-');
  const appDataDir = makeTempDir('tg-fc-cap-app-');
  const now = Date.parse('2026-12-10T12:00:00Z');

  // 1) 超 24h 旧会话（25 小时前）不应被扫描
  const stalePath = writeTranscriptLines(appDataDir, 'conv-stale', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 25 * 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now - 25 * 3600_000).toISOString(),
      content: 'Error: stale failure'
    }
  ]);
  const staleDate = new Date(now - 25 * 3600_000);
  utimesSync(stalePath, staleDate, staleDate);

  // 2) >700KB 超大 transcript：头部放置旧错误，尾部放置新错误；首次采集仅读尾部 512KB，头部错误不会被扫入
  const padPayload = 'x'.repeat(2048);
  const bigLines = [
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'head-cmd' } }]
    }),
    JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      created_at: new Date(now - 3600_000).toISOString(),
      content: 'Error: ancient head failure should be skipped'
    })
  ];
  for (let i = 0; i < 320; i += 1) {
    bigLines.push(JSON.stringify({ step_index: i + 2, type: 'USER_INPUT', content: padPayload }));
  }
  bigLines.push(
    JSON.stringify({
      step_index: 500,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 5000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'tail-cmd' } }]
    }),
    JSON.stringify({
      step_index: 501,
      type: 'GENERIC',
      created_at: new Date(now - 4000).toISOString(),
      content: 'Error: tail failure captured'
    })
  );
  const bigPath = writeTranscriptLines(appDataDir, 'conv-big', bigLines);
  assert.ok(statSync(bigPath).size > 600 * 1024);

  const res = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    maxSessions: 20
  });
  assert.equal(res.skipped, false);
  assert.equal(res.scannedSessions, 1);
  assert.equal(res.inserted, 1);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db.prepare('SELECT conversation_id, target FROM friction_signals').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].conversation_id, 'conv-big');
    assert.equal(rows[0].target, 'tail-cmd');
  } finally {
    db.close();
  }
});

// =============================================================================
// 4. events.jsonl 增量读取、滚动压缩不重复采集与 gate_intercept / escape_hatch
// =============================================================================

test('friction-collector: events.jsonl 增量采集 gate_intercept / escape_hatch 与滚动压缩去重', () => {
  const dataDir = makeTempDir('tg-fc-ev-data-');
  const appDataDir = makeTempDir('tg-fc-ev-app-');
  const now = Date.parse('2026-12-10T13:00:00Z');

  // 写入 3 条事件：deny、terminate、escape_hatch（allow + #allow-danger）、以及一条普通 info（不采集）
  const ev1 = appendEvent(
    {
      id: 'ev-deny-1',
      ts: now - 30_000,
      event: 'PreToolUse',
      rule: 'safety_fence_fs',
      action: 'deny',
      conversationId: 'conv-ev',
      target: 'rm -rf /',
      reason: '越界强删'
    },
    { dataDir }
  );
  const ev2 = appendEvent(
    {
      id: 'ev-term-1',
      ts: now - 20_000,
      event: 'PreInvocation',
      rule: 'cold_start_model_switch',
      action: 'terminate',
      conversationId: 'conv-ev',
      target: '200K ctx',
      reason: '切换模型（如需强行继续请添加 #force）'
    },
    { dataDir }
  );
  const ev3 = appendEvent(
    {
      id: 'ev-esc-1',
      ts: now - 10_000,
      event: 'PreToolUse',
      rule: 'safety_fence_git',
      action: 'allow',
      conversationId: 'conv-ev',
      target: 'git reset --hard',
      reason: '命中 #allow-danger 逃生口单次放行'
    },
    { dataDir }
  );
  appendEvent(
    {
      id: 'ev-info-1',
      ts: now - 5_000,
      event: 'PreInvocation',
      rule: 'cold_start_disabled',
      action: 'info',
      conversationId: 'conv-ev',
      target: '180K ctx',
      reason: '普通信息日志'
    },
    { dataDir }
  );
  assert.ok(ev1 && ev2 && ev3);

  const run1 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { 'conv-ev': 'ws-ev' }
  });
  assert.equal(run1.signalsByType.gate_intercept, 2, 'deny 与 terminate 均应记为 gate_intercept（不误判提示词里的 #force）');
  assert.equal(run1.signalsByType.escape_hatch, 1);
  assert.equal(run1.inserted, 3);

  // 无新增事件重跑：增量 offset 不重复采集
  const run2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 1000 });
  assert.equal(run2.inserted, 0);

  // 模拟 events.jsonl 触发滚动压缩：裁剪掉第 1 行 ev1，保留 ev2/ev3，并追加新逃生口事件 ev4
  const eventsPath = getEventsPath(dataDir);
  const existingLines = readFileSync(eventsPath, 'utf8').trim().split(/\r?\n/);
  const ev4 = {
    id: 'ev-esc-2',
    ts: now + 2000,
    iso: new Date(now + 2000).toISOString(),
    event: 'Stop',
    rule: 'daily_review_escape',
    action: 'allow',
    conversationId: 'conv-ev',
    target: '3 文件',
    reason: '用户附带 #skip-review 放行'
  };
  writeFileSync(
    eventsPath,
    [existingLines[1], existingLines[2], JSON.stringify(ev4)].join('\n') + '\n',
    'utf8'
  );

  const run3 = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 3000,
    workspaceByConversation: { 'conv-ev': 'ws-ev' }
  });
  assert.equal(run3.inserted, 1, '压缩重置后仅新事件入库，已存在事件通过 uid 幂等去重');

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT signal_type, target, fingerprint, workspace_hash FROM friction_signals ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 4);
    assert.deepEqual(
      rows.map((r) => [r.signal_type, r.target]),
      [
        ['gate_intercept', 'safety_fence_fs'],
        ['gate_intercept', 'cold_start_model_switch'],
        ['escape_hatch', '#allow-danger'],
        ['escape_hatch', '#skip-review']
      ]
    );
    assert.equal(rows[2].fingerprint, 'allow-danger');
    assert.equal(rows[3].fingerprint, 'skip-review');
    assert.equal(rows[0].workspace_hash, 'ws-ev');
  } finally {
    db.close();
  }
});

// =============================================================================
// 5. memory_hit 回写 hit_count、#memory-stale 标过期重建索引与 CLI 独占锁避让
// =============================================================================

test('friction-collector: memory_hit 回写 hit_count、#memory-stale 标过期与 CLI 独占锁避让', () => {
  const dataDir = makeTempDir('tg-fc-fb-data-');
  const appDataDir = makeTempDir('tg-fc-fb-app-');
  const now = Date.parse('2026-12-10T14:00:00Z');

  // 预置记忆并生成索引
  const mem = upsertProjectMemory(
    {
      workspaceHash: 'ws-fb',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '使用 UTF-8 无 BOM 写入 JSON',
      guidance: '配置文件禁止写入 BOM 头'
    },
    { dataDir, now }
  );
  assert.ok(mem.id > 0);
  rebuildMemoryIndex('ws-fb', { dataDir, now });
  assert.equal(readMemoryIndex('ws-fb', { dataDir })?.entries.length, 1);

  // 追加 memory_hit 信号（模拟 Hook 召回命中）
  const hitRes = appendPendingSignal(
    {
      type: 'memory_hit',
      ts: now + 1000,
      workspaceHash: 'ws-fb',
      conversationId: 'conv-fb',
      ids: [mem.id]
    },
    { dataDir }
  );
  assert.equal(hitRes.ok, true);

  // 场景 A：CLI 持独占锁期间，collectFrictionSignalsOnce 必须完全避让，不消费信号也不推进水位
  const lockHandle = acquireExclusiveLock({ dataDir, pid: process.pid, now: now + 2000 });
  assert.equal(lockHandle.acquired, true);

  writeTranscriptLines(appDataDir, 'conv-fb', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now + 2100).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now + 2200).toISOString(),
      content: 'Error: locked test fail'
    }
  ]);

  const skippedRun = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 2500,
    workspaceByConversation: { 'conv-fb': 'ws-fb' }
  });
  assert.equal(skippedRun.skipped, true);
  assert.equal(skippedRun.reason, 'exclusive_lock');
  assert.equal(
    readFileSync(getPendingSignalsPath(dataDir), 'utf8').length > 0,
    true
  );
  assert.equal(
    listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0].hitCount,
    0,
    '持锁期间不得修改 project_memories.hit_count'
  );
  assert.equal(
    readEvents({ dataDir, rule: 'evolution_exclusive_lock_skip' }).length,
    1,
    '遇独占锁跳过应记录节流事件'
  );

  // 检查 state 文件与 offset 文件未被推进
  let stateExists = true;
  try {
    statSync(getFrictionCollectorStatePath(dataDir));
  } catch {
    stateExists = false;
  }
  assert.equal(stateExists, false, '持锁跳过不得推进 friction-collector-state.json');

  let offsetExists = true;
  try {
    statSync(getPendingOffsetPath(dataDir));
  } catch {
    offsetExists = false;
  }
  assert.equal(offsetExists, false, '持锁跳过不得推进 pending-signals.offset.json');

  // 场景 B：释放独占锁后，下一轮采集完整恢复：落库 cmd_fail、回写 hit_count=1 且不重复累加
  releaseExclusiveLock(lockHandle);

  const runAfterUnlock = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 5000,
    workspaceByConversation: { 'conv-fb': 'ws-fb' }
  });
  assert.equal(runAfterUnlock.skipped, false);
  assert.equal(runAfterUnlock.signalsByType.cmd_fail, 1);
  assert.equal(runAfterUnlock.feedback.processedHits, 1);
  assert.equal(runAfterUnlock.feedback.hitUpdates, 1);

  const memAfterHit = listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0];
  assert.equal(memAfterHit.hitCount, 1);
  assert.equal(memAfterHit.lastHitMs, now + 1000);

  // 幂等重跑不得重复累加 hit_count
  const runIdem = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 6000 });
  assert.equal(runIdem.feedback.processedHits, 0);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0].hitCount, 1);

  // 场景 C：同会话追加 user_correction（#memory-stale）-> 记忆标为 stale 且索引立即剔除
  appendPendingSignal(
    {
      type: 'user_correction',
      ts: now + 10_000,
      workspaceHash: 'ws-fb',
      conversationId: 'conv-fb',
      target: '#memory-stale'
    },
    { dataDir }
  );

  const runStale = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 12_000 });
  assert.equal(runStale.feedback.processedCorrections, 1);
  assert.equal(runStale.feedback.staledMemories, 1);

  const memAfterStale = listProjectMemories({ dataDir, workspaceHash: 'ws-fb' })[0];
  assert.equal(memAfterStale.status, 'stale');
  assert.equal(readMemoryIndex('ws-fb', { dataDir })?.entries.length, 0, '标为 stale 后必须从索引中立即移除');
});

// =============================================================================
// 6. M5 回归：写库异常不得推进 friction-collector-state.json 水位，恢复后完整补采集
// =============================================================================

test('friction-collector (M5): evolution.db 写库失败时不推进水位，恢复后重试完整入库', () => {
  const dataDir = makeTempDir('tg-fc-m5-data-');
  const appDataDir = makeTempDir('tg-fc-m5-app-');
  const now = Date.parse('2026-12-10T15:00:00Z');
  const convId = 'conv-m5-db-fail';

  writeTranscriptLines(appDataDir, convId, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 5000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      created_at: new Date(now - 4000).toISOString(),
      content: 'Error: simulated test fail before db ready'
    }
  ]);
  appendEvent(
    {
      id: 'ev-m5-deny',
      ts: now - 3000,
      event: 'PreToolUse',
      rule: 'safety_fence_fs',
      action: 'deny',
      conversationId: convId,
      target: 'rm -rf /',
      reason: '安全拦截'
    },
    { dataDir }
  );

  // 在 evolution.db 路径预置同名目录制造真实 SQLite 打开/写库失败
  const dbPath = getEvolutionDbPath(dataDir);
  mkdirSync(dbPath, { recursive: true });

  const failRes = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { [convId]: 'ws-m5' }
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.skipped, false);
  assert.equal(
    existsSync(getFrictionCollectorStatePath(dataDir)),
    false,
    'insertFrictionSignals 写库失败时严禁创建或推进 friction-collector-state.json'
  );

  // 移除占位目录后重试，所有 transcript 与 events 信号必须完整入库
  rmSync(dbPath, { recursive: true, force: true });
  const okRes = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now: now + 2000,
    workspaceByConversation: { [convId]: 'ws-m5' }
  });
  assert.equal(okRes.skipped, false);
  assert.equal(okRes.inserted, 2);
  assert.equal(okRes.signalsByType.cmd_fail, 1);
  assert.equal(okRes.signalsByType.gate_intercept, 1);
  assert.equal(existsSync(getFrictionCollectorStatePath(dataDir)), true);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = db
      .prepare('SELECT signal_type, workspace_hash FROM friction_signals ORDER BY id ASC')
      .all();
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => [r.signal_type, r.workspace_hash]),
      [
        ['cmd_fail', 'ws-m5'],
        ['gate_intercept', 'ws-m5']
      ]
    );
  } finally {
    db.close();
  }
});

test('friction-collector: 新版后台任务输出不误报 cmd_fail，多行测试报错聚焦摘要且与 computeErrorFingerprint 对齐', () => {
  const bgContent =
    'Tool is running as a background task with task id: 1a3b4506-0fbc-4e82-971d-702f8c5a74f3/task-562\nTask Description: Remove-Item temp.mjs -Force -ErrorAction SilentlyContinue';
  const bgOutcome = extractCommandOutcome(bgContent);
  assert.equal(bgOutcome.kind, 'background', '新版后台任务提示含 -ErrorAction 绝不得误判为 cmd_fail');

  // 反向边界：命令已带非零退出码且输出正文恰好引用了 "Tool is running as a background task" 字符串，不得被吞成 background
  const failedMentionBg =
    'Command exited with code 1.\nCommand output:\nAssertionError: expected Tool is running as a background task to match';
  const failedMentionOutcome = extractCommandOutcome(failedMentionBg);
  assert.equal(failedMentionOutcome.kind, 'fail', '带明确退出码的失败输出中提及后台字样必须判为 fail');
  assert.equal(failedMentionOutcome.exitCode, 1);

  const multiFailContent = [
    'Command exited with code 1. Command output:',
    'npm notice run tiangong@0.22.0 build',
    '\u2714 ok-case-1 (18.42ms)',
    '\u2714 ok-case-2 (25.10ms)',
    '\u2139 failing tests:',
    'test at test/demo.test.mjs:19:1',
    '\u2716 demo: assert fail (11.23ms)',
    '  AssertionError [ERR_ASSERTION]: expected 1 to equal 2'
  ].join('\n');

  const state = {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: 'ws-bg',
    pendingToolCalls: [],
    lastCommand: null,
    recentFailedCmds: [],
    editCounts: {},
    emittedRepeats: []
  };
  const now = Date.parse('2026-12-10T15:00:00Z');
  const sigs = extractTranscriptFrictionSignals(
    [
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 20_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"Remove-Item temp.mjs -ErrorAction SilentlyContinue"' } }]
      },
      {
        type: 'GENERIC',
        created_at: new Date(now - 19_000).toISOString(),
        content: bgContent
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 10_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm run build && node --test test/demo.test.mjs"' } }]
      },
      {
        type: 'GENERIC',
        created_at: new Date(now - 9_000).toISOString(),
        content: multiFailContent
      }
    ],
    state,
    { conversationId: 'conv-bg-multi', workspaceHash: 'ws-bg', now }
  );

  assert.equal(sigs.length, 1, '后台任务不得产生 cmd_fail，仅真实失败命令产生 1 条');
  assert.equal(sigs[0].signalType, 'cmd_fail');
  assert.equal(
    sigs[0].fingerprint,
    computeErrorFingerprint(multiFailContent),
    '采集器指纹必须与原始多行输出经 computeErrorFingerprint 计算的结果完全一致（保障通道 F 召回直击）'
  );
  assert.ok(
    sigs[0].payload.errorSummary.includes('AssertionError') && !sigs[0].payload.errorSummary.includes('npm notice'),
    'errorSummary 应聚焦到真实报错内容而非前导 npm notice'
  );
});

// =============================================================================
// 6. 噪声降噪、提炼会话排除与缺失工作区回填
// =============================================================================

test('friction-collector: 钩子拦截与错配工具输出不计 cmd_fail，会话产物路径不计反复编辑', () => {
  assert.equal(
    extractCommandOutcome('Encountered error in step execution: tool call denied by pre-tool hook: 【天工日常代码审查门禁】').kind,
    'neutral'
  );
  assert.equal(
    extractCommandOutcome('Partial read (lines 1-200 of 400).\n1: Command exited with code 1.\n2: Error: boom').kind,
    'neutral',
    'read_file 正文中恰好含命令结果字样时不得判为失败'
  );
  assert.equal(
    extractCommandOutcome('Showing lines 1-20 of 50\n12: Command exited with code 0.').kind,
    'neutral',
    '错配输出也不得被当成成功修复'
  );
  assert.equal(extractCommandOutcome('Command exited with code 1.\nCommand output:\nError: boom').kind, 'fail');

  const state = {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: '',
    pendingToolCalls: [],
    lastCommand: null,
    recentFailedCmds: [],
    editCounts: {},
    emittedRepeats: []
  };
  const now = Date.parse('2026-12-11T08:00:00Z');
  const planPath = 'C:/Users/u/.gemini/antigravity/brain/conv-x/.system_generated/swarm/plan.json';
  const sigs = extractTranscriptFrictionSignals(
    [
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 10_000).toISOString(),
        tool_calls: [1, 2, 3, 4, 5].map(() => ({ name: 'write_file', args: { Path: planPath } }))
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 9_000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"git commit -m x"' } }]
      },
      {
        type: 'GENERIC',
        created_at: new Date(now - 8_000).toISOString(),
        content: 'Encountered error in step execution: tool call denied by pre-tool hook: 拦截直接 git commit'
      }
    ],
    state,
    { conversationId: 'conv-x', workspaceHash: 'ws-x', now }
  );
  assert.deepEqual(sigs, [], '会话产物反复编辑与钩子拦截均不应产生信号');
});

test('friction-collector: 一键提炼会话及其子代理的摩擦与门禁事件不回流为项目线索', () => {
  const dataDir = makeTempDir('tg-fc-evo-data-');
  const appDataDir = makeTempDir('tg-fc-evo-app-');
  const now = Date.parse('2026-12-11T09:00:00Z');
  const mainId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const subId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const normalId = 'cccccccc-1111-2222-3333-444444444444';
  const failSteps = (base) => [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(base).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }]
    },
    {
      type: 'GENERIC',
      created_at: new Date(base + 1000).toISOString(),
      content: "Command exited with code 1.\nCommand output:\nParserError: Missing type name after '['."
    }
  ];

  writeTranscriptLines(appDataDir, mainId, [
    { type: 'USER_INPUT', created_at: new Date(now - 60_000).toISOString(), content: '<USER_REQUEST>\n请对目标工作区执行一次天工主动演进语义提炼（/evolve）\n</USER_REQUEST>' },
    ...failSteps(now - 50_000)
  ]);
  writeTranscriptLines(appDataDir, subId, [
    { type: 'SYSTEM_MESSAGE', created_at: new Date(now - 40_000).toISOString(), content: `[Message] timestamp=x sender=${mainId} priority=MESSAGE_PRIORITY_HIGH content=请只读核实` },
    ...failSteps(now - 30_000)
  ]);
  writeTranscriptLines(appDataDir, normalId, [
    { type: 'USER_INPUT', created_at: new Date(now - 20_000).toISOString(), content: '修一下构建' },
    ...failSteps(now - 15_000)
  ]);
  appendEvent(
    { id: 'ev-evo-sub', ts: now - 25_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: subId, target: 'Remove-Item', reason: '拦截' },
    { dataDir }
  );

  const res = collectFrictionSignalsOnce({
    dataDir,
    appDataDir,
    now,
    workspaceByConversation: { [mainId]: 'ws-e', [subId]: 'ws-e', [normalId]: 'ws-e' }
  });
  assert.equal(res.signalsByType.cmd_fail, 1, '仅普通会话的失败命令计入');
  assert.equal(res.signalsByType.gate_intercept, 0, '提炼子代理的门禁拦截不计入');

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const convs = db.prepare('SELECT DISTINCT conversation_id AS c FROM friction_signals').all().map((r) => r.c);
    assert.deepEqual(convs, [normalId]);
  } finally {
    db.close();
  }
  const state = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.equal(state.sessions[mainId].evolveExcluded, true);
  assert.equal(state.sessions[subId].evolveExcluded, true);
  assert.equal(state.sessions[normalId].evolveExcluded, false);
});

test('friction-collector: 缺失工作区归属的历史信号按 transcript 工作目录回填，失败会话限频重试', () => {
  const dataDir = makeTempDir('tg-fc-bf-data-');
  const appDataDir = makeTempDir('tg-fc-bf-app-');
  const wsRoot = makeTempDir('tg-fc-bf-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T10:00:00Z');
  const convKnown = 'dddddddd-1111-2222-3333-444444444444';
  const convUnknown = 'eeeeeeee-1111-2222-3333-444444444444';

  recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, dataDir, now });
  insertFrictionSignals([
    { uid: 'bf-1', ts: now - 3 * 24 * 3600_000, workspaceHash: '', conversationId: convKnown, signalType: 'gate_intercept', target: 'daily_review_before_commit', fingerprint: 'daily_review_before_commit' },
    { uid: 'bf-2', ts: now - 3 * 24 * 3600_000, workspaceHash: '', conversationId: convUnknown, signalType: 'gate_intercept', target: 'cold_start_breaker', fingerprint: 'cold_start_breaker' }
  ], { dataDir, now });

  const transcriptPath = writeTranscriptLines(appDataDir, convKnown, [
    { type: 'USER_INPUT', created_at: new Date(now - 4 * 24 * 3600_000).toISOString(), content: 'hi' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 4 * 24 * 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"', Cwd: `"${join(wsRoot, 'src').replace(/\\/g, '/')}"` } }]
    }
  ]);
  const oldTime = new Date(now - 4 * 24 * 3600_000);
  utimesSync(transcriptPath, oldTime, oldTime);

  const res = collectFrictionSignalsOnce({ dataDir, appDataDir, now });
  assert.equal(res.backfilledWorkspaceSignals, 1);
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const rows = new Map(db.prepare('SELECT uid, workspace_hash FROM friction_signals').all().map((r) => [r.uid, r.workspace_hash]));
    assert.equal(rows.get('bf-1'), wsHash, '子目录工作目录应归属到已登记的工作区根');
    assert.equal(rows.get('bf-2'), '', '无法推断的会话保持为空');
  } finally {
    db.close();
  }
  const state = JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8'));
  assert.ok(state.wsBackfillTried[convUnknown] > 0);

  const res2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 60_000 });
  assert.equal(res2.backfilledWorkspaceSignals, 0, '6 小时内不重复尝试已失败的会话');
});

test('friction-collector: 回填不被最近 20 个不可解析会话饿死；首条消息超长的提炼子代理与窗口外提炼会话的门禁事件仍被排除', () => {
  const dataDir = makeTempDir('tg-fc-bf2-data-');
  const appDataDir = makeTempDir('tg-fc-bf2-app-');
  const wsRoot = makeTempDir('tg-fc-bf2-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T11:00:00Z');
  const uuid = (n) => `${String(n).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`;

  // 1) 20 个较新的无 transcript 会话 + 1 个较旧但可解析的会话
  recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, dataDir, now });
  const rows = [];
  for (let i = 1; i <= 20; i += 1) {
    rows.push({ uid: `nb-${i}`, ts: now - i * 60_000, workspaceHash: '', conversationId: uuid(i), signalType: 'gate_intercept', target: 'r', fingerprint: 'r' });
  }
  const oldConv = uuid(99);
  rows.push({ uid: 'nb-old', ts: now - 2 * 24 * 3600_000, workspaceHash: '', conversationId: oldConv, signalType: 'gate_intercept', target: 'r', fingerprint: 'r' });
  insertFrictionSignals(rows, { dataDir, now });
  const oldTranscript = writeTranscriptLines(appDataDir, oldConv, [
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 2 * 24 * 3600_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"', Cwd: `"${wsRoot.replace(/\\/g, '/')}"` } }]
    }
  ]);
  const old = new Date(now - 2 * 24 * 3600_000);
  utimesSync(oldTranscript, old, old);

  // 2) 首条 SYSTEM_MESSAGE 超过 64KB 的提炼子代理 + mtime 在窗口外的提炼主会话（仅产生门禁事件）
  const mainId = 'ffffffff-1111-2222-3333-444444444444';
  const subId = 'ffffffff-5555-6666-7777-888888888888';
  const mainTranscript = writeTranscriptLines(appDataDir, mainId, [
    { type: 'USER_INPUT', created_at: new Date(now - 3 * 24 * 3600_000).toISOString(), content: '请对目标工作区执行一次天工主动演进语义提炼（/evolve）' }
  ]);
  utimesSync(mainTranscript, old, old);
  writeTranscriptLines(appDataDir, subId, [
    { type: 'SYSTEM_MESSAGE', created_at: new Date(now - 30_000).toISOString(), content: `[Message] timestamp=x sender=${mainId} priority=HIGH content=${'聚类'.repeat(40_000)}` },
    {
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 20_000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }]
    },
    { type: 'GENERIC', created_at: new Date(now - 19_000).toISOString(), content: "Command exited with code 1.\nParserError: Missing type name after '['." }
  ]);
  appendEvent(
    { id: 'ev-evo-main', ts: now - 10_000, event: 'PreToolUse', rule: 'safety_fence_fs', action: 'deny', conversationId: mainId, target: 'x', reason: 'y' },
    { dataDir }
  );

  const run1 = collectFrictionSignalsOnce({ dataDir, appDataDir, now, workspaceByConversation: { [subId]: wsHash } });
  assert.equal(run1.signalsByType.cmd_fail, 0, '首条消息超长的提炼子代理仍应被识别并排除');
  assert.equal(run1.signalsByType.gate_intercept, 0, '窗口外提炼会话的门禁事件也应被排除');
  assert.equal(run1.backfilledWorkspaceSignals, 0, '首轮只尝试最近 20 个不可解析会话');

  const run2 = collectFrictionSignalsOnce({ dataDir, appDataDir, now: now + 60_000 });
  assert.equal(run2.backfilledWorkspaceSignals, 1, '冷却中的会话跳过后，第 21 个可解析会话得以回填');
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    assert.equal(db.prepare("SELECT workspace_hash AS w FROM friction_signals WHERE uid = 'nb-old'").get().w, wsHash);
  } finally {
    db.close();
  }
});
