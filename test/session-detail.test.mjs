import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  INSIGHTS_SCHEMA_VERSION,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES
} from '../src/core/insights-contract.mjs';
import { scanPrefixFingerprintsOnce } from '../src/core/prefix-fingerprint.mjs';
import {
  previewSessionFile,
  readSessionDetail,
  readSessionStepDetail
} from '../src/core/session-detail.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createSessionTestEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-session-detail-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'antigravity');
  const configRoot = join(root, 'config');
  const workspaceRoot = join(root, 'workspace');
  const outsideRoot = join(root, 'outside');

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(configRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });

  const summariesDbPath = join(appDataDir, 'conversation_summaries.db');
  const sumDb = new DatabaseSync(summariesDbPath);
  sumDb.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      not_fully_idle INTEGER,
      killed INTEGER,
      last_user_input_time TEXT,
      last_user_input_step_index INTEGER,
      group_id TEXT
    );
  `);
  sumDb.close();

  return {
    root,
    dataDir,
    appDataDir,
    configRoot,
    workspaceRoot,
    outsideRoot,
    upsertSummary(row) {
      const db = new DatabaseSync(summariesDbPath);
      db.prepare(`
        INSERT OR REPLACE INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, agent_name,
          parent_conversation_id, nesting_depth, not_fully_idle, killed,
          last_user_input_time, last_user_input_step_index, group_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.conversationId,
        row.title || '',
        row.preview || '',
        row.stepCount || 0,
        row.lastModifiedTime || new Date().toISOString(),
        JSON.stringify(row.workspaceUris || []),
        row.status || 'CASCADE_RUN_STATUS_IDLE',
        row.source || 'desktop',
        row.projectId || '',
        row.agentName || '',
        row.parentConversationId || '',
        row.nestingDepth || 0,
        row.notFullyIdle ? 1 : 0,
        row.killed ? 1 : 0,
        row.lastUserInputTime || '',
        row.lastUserInputStepIndex ?? null,
        row.groupId || ''
      );
      db.close();
    },
    writeConvDb(convId, { generations = [], steps = [] } = {}) {
      const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE IF NOT EXISTS steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER,
          status INTEGER,
          has_subtrajectory INTEGER DEFAULT 0,
          metadata BLOB,
          error_details BLOB,
          step_format TEXT DEFAULT ''
        );
      `);
      for (const g of generations) {
        db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)').run(
          g.idx,
          buildGenMetadataBlob(g)
        );
      }
      for (const s of steps) {
        db.prepare(
          'INSERT OR REPLACE INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, step_format) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(
          s.idx,
          s.stepType ?? 132,
          s.status ?? 3,
          s.hasSubtrajectory ? 1 : 0,
          s.timings ? buildStepMetadataBlob(s.timings) : null,
          s.errorDetails ?? null,
          s.stepFormat || ''
        );
      }
      db.close();
    },
    writeTranscript(convId, lines, { full = false } = {}) {
      const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const fileName = full ? 'transcript_full.jsonl' : 'transcript.jsonl';
      const body = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
      writeFileSync(join(logsDir, fileName), body, 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function toFileUri(localPath) {
  const norm = localPath.replace(/\\/g, '/');
  return norm.startsWith('/') ? `file://${norm}` : `file:///${norm}`;
}

test('session-detail: 完整解析 Stats / Composition / Step+Turn Timeline / CacheDrop 文件级归因 / FileActivity / CommandActivity', () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 1, 10, 0, 0);
  const convId = 'conv-main-full';
  const childId = 'conv-child-1';

  try {
    // 准备全局与工作区前缀文件并建立指纹基线
    writeFileSync(join(env.configRoot, 'AGENTS.md'), '# Global Rule\nKeep concise.\n', 'utf8');
    mkdirSync(join(env.configRoot, 'skills', 'alpha-skill'), { recursive: true });
    writeFileSync(
      join(env.configRoot, 'skills', 'alpha-skill', 'SKILL.md'),
      '---\nname: alpha-skill\ndescription: alpha helper\n---\n# Alpha body\n',
      'utf8'
    );
    writeFileSync(join(env.workspaceRoot, 'AGENTS.md'), '# Project Rule v1\nOriginal rules.\n', 'utf8');
    mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
    const appTsPath = join(env.workspaceRoot, 'src', 'app.ts');
    writeFileSync(appTsPath, 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n', 'utf8');

    const imgDir = join(env.appDataDir, 'brain', convId, '.user_uploaded');
    mkdirSync(imgDir, { recursive: true });
    const shotPath = join(imgDir, 'shot.png');
    writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]));

    // 1) 基线扫描
    scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.workspaceRoot],
      now: baseTs
    });

    // 2) 在第 2 次请求（baseTs + 120_000）前修改工作区 AGENTS.md，产生精确变更时间线记录
    writeFileSync(
      join(env.workspaceRoot, 'AGENTS.md'),
      '# Project Rule v2\nUpdated rules trigger prefix invalidation.\n',
      'utf8'
    );
    scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.workspaceRoot],
      now: baseTs + 115_000
    });

    env.upsertSummary({
      conversationId: convId,
      title: '主会话上下文分析',
      stepCount: 14,
      lastModifiedTime: new Date(baseTs + 240_000).toISOString(),
      workspaceUris: [toFileUri(env.workspaceRoot)],
      status: 'CASCADE_RUN_STATUS_IDLE'
    });
    env.upsertSummary({
      conversationId: childId,
      title: '子代理任务',
      parentConversationId: convId,
      agentName: 'research',
      nestingDepth: 1,
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });

    env.writeConvDb(convId, {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 60_000,
          cacheReadTokens: 0,
          outputTokens: 600,
          thinkingTokens: 400,
          answerTokens: 200,
          contextUsedTokens: 60_000,
          contextMaxTokens: 1_000_000,
          ttftMs: 800,
          streamingMs: 1200,
          stepIndices: [2]
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 10_000,
          cacheReadTokens: 70_000,
          outputTokens: 900,
          thinkingTokens: 500,
          answerTokens: 400,
          contextUsedTokens: 80_000,
          contextMaxTokens: 1_000_000,
          ttftMs: 600,
          streamingMs: 1400,
          stepIndices: [5]
        },
        {
          idx: 2,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 90_000,
          cacheReadTokens: 0,
          outputTokens: 700,
          thinkingTokens: 300,
          answerTokens: 400,
          contextUsedTokens: 90_000,
          contextMaxTokens: 1_000_000,
          ttftMs: 900,
          streamingMs: 1100,
          stepIndices: [10]
        },
        {
          idx: 3,
          modelName: 'Gemini 4 Hydrogen (High)',
          inputTokens: 55_000,
          cacheReadTokens: 0,
          outputTokens: 500,
          thinkingTokens: 200,
          answerTokens: 300,
          contextUsedTokens: 55_000,
          contextMaxTokens: 1_000_000,
          ttftMs: 400,
          streamingMs: 600,
          retries: 1,
          contextCategories: [
            { label: 'System & Prefix', tokens: 30_000, children: [{ label: 'Rules', tokens: 1200 }] },
            { label: 'Conversation', tokens: 25_000, children: [] }
          ],
          stepIndices: [14]
        }
      ],
      steps: [
        { idx: 0, stepType: 101, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 10 } },
        { idx: 1, stepType: 14, status: 3, timings: { createdMs: baseTs + 1000, completedMs: baseTs + 1050 } },
        { idx: 2, stepType: 15, status: 3, timings: { createdMs: baseTs + 2000, completedMs: baseTs + 4000 } },
        { idx: 3, stepType: 132, status: 3, timings: { createdMs: baseTs + 4100, completedMs: baseTs + 4250 } },
        { idx: 4, stepType: 132, status: 3, timings: { createdMs: baseTs + 4260, completedMs: baseTs + 4410 } },
        { idx: 5, stepType: 15, status: 3, timings: { createdMs: baseTs + 5000, completedMs: baseTs + 7000 } },
        { idx: 6, stepType: 132, status: 3, timings: { createdMs: baseTs + 7100, completedMs: baseTs + 7200 } },
        { idx: 7, stepType: 132, status: 3, timings: { createdMs: baseTs + 7300, completedMs: baseTs + 7400 } },
        { idx: 8, stepType: 132, status: 3, timings: { createdMs: baseTs + 7500 } },
        { idx: 9, stepType: 14, status: 3, timings: { createdMs: baseTs + 118_000, completedMs: baseTs + 118_050 } },
        { idx: 10, stepType: 15, status: 3, timings: { createdMs: baseTs + 120_000, completedMs: baseTs + 122_000 } },
        { idx: 11, stepType: 132, status: 4, timings: { createdMs: baseTs + 122_100, completedMs: baseTs + 122_600 }, errorDetails: Buffer.from('exit 1') },
        { idx: 12, stepType: 101, status: 3, timings: { createdMs: baseTs + 130_000, completedMs: baseTs + 130_010 } },
        { idx: 13, stepType: 23, status: 3, timings: { createdMs: baseTs + 180_000, completedMs: baseTs + 180_100 } },
        { idx: 14, stepType: 15, status: 3, timings: { createdMs: baseTs + 240_000, completedMs: baseTs + 241_000 } }
      ]
    });

    env.writeTranscript(convId, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(baseTs).toISOString(), content: 'System boot instructions.' },
      {
        step_index: 1,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(baseTs + 1000).toISOString(),
        content: 'Please inspect src/app.ts and check status.',
        media: [{ mime_type: 'image/png', uri: shotPath }]
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 4000).toISOString(),
        model: 'Gemini 4 Neon (XHigh)',
        thinking: 'Need to read skill and check git status.',
        content: 'Let me load alpha-skill and run git status.',
        tool_calls: [
          { name: 'read_file', args: { Path: join(env.configRoot, 'skills', 'alpha-skill', 'SKILL.md') } },
          { name: 'run_command', args: { CommandLine: 'git status --short', Cwd: env.workspaceRoot } }
        ]
      },
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: new Date(baseTs + 4250).toISOString(), content: '---\nname: alpha-skill\n---' },
      { step_index: 4, type: 'GENERIC', status: 'DONE', created_at: new Date(baseTs + 4410).toISOString(), content: 'Command exited with code 0.\nM README.md' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 7000).toISOString(),
        model: 'Gemini 4 Neon (XHigh)',
        thinking: 'Now apply edits and read slices.',
        content: 'Updating source files.',
        tool_calls: [
          { name: 'write_file', args: { Path: join(env.workspaceRoot, 'src', 'new.ts'), Content: 'const x = 1;\nconst y = 2;\nexport { x, y };' } },
          { name: 'edit_file', args: { Path: appTsPath, Target: 'export const b = 2;', Replacement: 'export const b = 20;\nexport const d = 4;' } },
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: env.workspaceRoot,
              edits: JSON.stringify([{ path: 'src/app.ts', hunks: [{ target: 'export const c = 3;', replacement: 'export const c = 30;' }] }])
            }
          },
          {
            name: 'mcp_agy-fast_fast_read_slices',
            args: { cwd: env.workspaceRoot, lineRanges: JSON.stringify(['src/app.ts:1-3']) }
          }
        ]
      },
      { step_index: 6, type: 'GENERIC', status: 'DONE', created_at: new Date(baseTs + 7200).toISOString(), content: 'Wrote file.' },
      { step_index: 7, type: 'GENERIC', status: 'DONE', created_at: new Date(baseTs + 7400).toISOString(), content: 'Edited file.' },
      { step_index: 8, type: 'GENERIC', status: 'DONE', created_at: new Date(baseTs + 7500).toISOString(), content: 'Applied hunks.' },
      { step_index: 9, type: 'USER_INPUT', status: 'DONE', created_at: new Date(baseTs + 118_000).toISOString(), content: 'Run tests and spawn helper.' },
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 122_000).toISOString(),
        model: 'Gemini 4 Neon (XHigh)',
        thinking: 'Run npm test and spawn research.',
        content: 'Running tests now.',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'NODE_ENV=test npm test', Cwd: env.workspaceRoot } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: 'Check docs' } }
        ]
      },
      {
        step_index: 11,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: new Date(baseTs + 122_600).toISOString(),
        content: 'Command exited with code 1.\nTest failed.',
        error: true
      },
      {
        step_index: 12,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(baseTs + 130_000).toISOString(),
        content: '<USER_SETTINGS_CHANGE>Model changed to Hydrogen</USER_SETTINGS_CHANGE>'
      },
      {
        step_index: 13,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: new Date(baseTs + 180_000).toISOString(),
        content: '# Resuming from a compaction\nSummary of prior turns.'
      },
      {
        step_index: 14,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 241_000).toISOString(),
        model: 'Gemini 4 Hydrogen (High)',
        thinking: 'Final wrap up.',
        content: 'All checks reviewed.'
      }
    ]);
    env.writeTranscript(convId, [{ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'Full system boot instructions.' }], { full: true });

    const stepDetailRes = readSessionDetail(convId, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      granularity: 'step',
      now: baseTs + 250_000
    });
    const turnDetailRes = readSessionDetail(convId, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      granularity: 'turn',
      now: baseTs + 250_000
    });

    assert.equal(stepDetailRes.schemaVersion, INSIGHTS_SCHEMA_VERSION);
    assert.equal(stepDetailRes.found, true);
    assert.deepEqual(stepDetailRes.available, {
      hasDb: true,
      hasTranscript: true,
      hasFullTranscript: true
    });

    // Meta 校验
    assert.equal(stepDetailRes.meta.title, '主会话上下文分析');
    assert.equal(stepDetailRes.meta.childCount, 1);
    assert.equal(stepDetailRes.meta.model, 'gemini-4-hydrogen-high');
    assert.equal(stepDetailRes.meta.modelLabel, 'Gemini 4 Hydrogen (High)');

    // Stats 校验
    assert.equal(stepDetailRes.stats.turnsCount, 2);
    assert.equal(stepDetailRes.stats.generationsCount, 4);
    assert.equal(stepDetailRes.stats.stepsCount, 15);
    assert.equal(stepDetailRes.stats.uncachedInputTokens, 215_000);
    assert.equal(stepDetailRes.stats.cacheReadTokens, 70_000);
    assert.equal(stepDetailRes.stats.thinkingTokens, 1400);
    assert.equal(stepDetailRes.stats.answerTokens, 1300);
    assert.equal(stepDetailRes.stats.unexpectedDrops, 1);
    assert.ok(stepDetailRes.stats.unexpectedWasteUsd > 0);
    assert.ok(stepDetailRes.stats.estimatedCostUsd > 0);
    assert.equal(stepDetailRes.stats.avgTtftMs, 675);
    assert.equal(stepDetailRes.stats.avgStreamingMs, 1075);
    // step 7 无 completedMs（durationMs=null）不得产生 NaN
    assert.equal(Number.isFinite(stepDetailRes.stats.toolDurationMs), true);
    assert.ok(stepDetailRes.stats.toolDurationMs >= 950);

    // Composition 校验（prefixLocal + prefixHost = staticPrefixTotalTokens）
    const comp = stepDetailRes.composition;
    assert.equal(comp.authoritativeUsedTokens, 55_000);
    assert.equal(comp.contextMaxTokens, 1_000_000);
    assert.equal(comp.fillPct, 5.5);
    assert.ok(comp.localPrefixTokens > 0);
    assert.equal(comp.localPrefixTokens + comp.hostPrefixTokens, comp.staticPrefixTotalTokens);
    assert.equal(comp.nativeBreakdown.length, 2);
    assert.equal(comp.segments.some((s) => s.key === 'free' && s.tokens === 945_000), true);

    // Step vs Turn Timeline 校验
    assert.equal(stepDetailRes.timeline.length, 4);
    assert.equal(turnDetailRes.timeline.length, 2);
    assert.equal(turnDetailRes.timeline[0].summaryLines.length, 3);
    assert.equal(turnDetailRes.timeline[1].totalCtxTokens, 55_000);

    // Events 校验（含掉缓存精确文件级归因）
    const dropEvents = stepDetailRes.events.filter((e) => e.type === 'cache_drop');
    assert.ok(dropEvents.length >= 2);
    const ruleDrop = dropEvents.find((e) => e.cause === 'prefix_rule_changed');
    assert.ok(ruleDrop, '应检测到工作区 AGENTS.md 变更引起的 prefix_rule_changed');
    assert.equal(ruleDrop.attribution.changedFiles[0].displayPath, '<workspace>/AGENTS.md');
    assert.ok(stepDetailRes.events.some((e) => e.type === 'skill_load'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'subagent_spawn'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'settings_change'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'compaction'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'model_switch'));

    // FileActivity 校验
    const appActivity = stepDetailRes.fileActivity.find((f) => f.name === 'app.ts');
    assert.ok(appActivity);
    assert.equal(appActivity.edits, 2);
    assert.equal(appActivity.reads, 1);
    assert.equal(appActivity.linesAdded, 3);
    assert.equal(appActivity.linesRemoved, 2);
    assert.equal(appActivity.previewable, true);

    const newFileActivity = stepDetailRes.fileActivity.find((f) => f.name === 'new.ts');
    assert.ok(newFileActivity);
    assert.equal(newFileActivity.writes, 1);
    assert.equal(newFileActivity.linesAdded, 3);

    const shotActivity = stepDetailRes.fileActivity.find((f) => f.name === 'shot.png');
    assert.ok(shotActivity);
    assert.equal(shotActivity.images, 1);
    assert.equal(shotActivity.previewable, true);

    // CommandActivity 校验
    assert.equal(stepDetailRes.commandActivity.totalCommands, 2);
    assert.equal(stepDetailRes.commandActivity.errorCount, 1);
    const gitExec = stepDetailRes.commandActivity.executions.find((c) => c.program === 'git');
    assert.ok(gitExec);
    assert.equal(gitExec.exitCode, 0);
    assert.equal(gitExec.status, 'ok');
    assert.equal(gitExec.durationMs, 150);
    const npmExec = stepDetailRes.commandActivity.executions.find((c) => c.program === 'npm');
    assert.ok(npmExec);
    assert.equal(npmExec.exitCode, 1);
    assert.equal(npmExec.status, 'error');
    assert.equal(npmExec.durationMs, 500);
  } finally {
    env.cleanup();
  }
});

test('session-detail: LRU 有界缓存命中、forceRefresh 绕过与超上限淘汰', () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 1, 12, 0, 0);
  try {
    for (let i = 0; i < 18; i++) {
      const id = `conv-lru-${i}`;
      env.writeConvDb(id, {
        generations: [{ idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 1000, stepIndex: 0 }],
        steps: [{ idx: 0, stepType: 15, status: 3, timings: { createdMs: baseTs + i * 1000, completedMs: baseTs + i * 1000 + 50 } }]
      });
    }

    const first = readSessionDetail('conv-lru-0', { dataDir: env.dataDir, appDataDir: env.appDataDir });
    const second = readSessionDetail('conv-lru-0', { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.strictEqual(first, second);

    const forced = readSessionDetail('conv-lru-0', { dataDir: env.dataDir, appDataDir: env.appDataDir, forceRefresh: true });
    assert.notStrictEqual(first, forced);

    // 写入其余 17 个会话，超过 LRU 16 上限，淘汰最旧缓存而不崩溃
    for (let i = 1; i < 18; i++) {
      const res = readSessionDetail(`conv-lru-${i}`, { dataDir: env.dataDir, appDataDir: env.appDataDir });
      assert.equal(res.found, true);
    }
    const reReadOldest = readSessionDetail('conv-lru-0', { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(reReadOldest.found, true);
    assert.notStrictEqual(reReadOldest, forced);
  } finally {
    env.cleanup();
  }
});

test('readSessionStepDetail: 按需流式扫描超大 transcript_full.jsonl 还原截断字段、256KB 上限保护与 sqlite_only 降级', () => {
  const env = createSessionTestEnv();
  const convId = 'conv-step-detail';
  const dbOnlyId = 'conv-sqlite-only';
  const baseTs = Date.UTC(2026, 11, 1, 14, 0, 0);

  try {
    env.writeConvDb(convId, {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 12000,
          cacheReadTokens: 3000,
          outputTokens: 800,
          thinkingTokens: 300,
          answerTokens: 500,
          stepIndices: [5]
        }
      ],
      steps: [
        { idx: 5, stepType: 15, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 1200 } },
        { idx: 6, stepType: 132, status: 3, timings: { createdMs: baseTs + 1250, completedMs: baseTs + 1350 } }
      ]
    });

    // transcript.jsonl 带截断标记
    env.writeTranscript(convId, [
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Neon (XHigh)',
        thinking: 'Short thinking',
        content: 'Truncated preview...',
        truncated_fields: ['content'],
        tool_calls: [{ name: 'read_file', args: { Path: 'README.md' } }]
      },
      {
        step_index: 6,
        type: 'GENERIC',
        status: 'DONE',
        content: 'Tool output truncated <truncated 500 chars>',
        truncated_fields: ['content']
      }
    ]);

    // 构造超过 2.5MB 的 transcript_full.jsonl，验证流式逐行扫描准确还原尾部目标步且正确截断超限单步
    const padding = 'P'.repeat(60_000);
    const fullLines = [];
    for (let i = 0; i < 45; i++) {
      fullLines.push({ step_index: 100 + i, type: 'GENERIC', content: padding });
    }
    fullLines.push({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'Gemini 4 Neon (XHigh)',
      thinking: 'Full restored thinking reasoning',
      content: 'Full restored complete planner answer content!',
      tool_calls: [{ name: 'read_file', args: { Path: 'README.md' } }]
    });
    fullLines.push({
      step_index: 6,
      type: 'GENERIC',
      status: 'DONE',
      content: 'Full restored README content without truncation!'
    });
    fullLines.push({
      step_index: 999,
      type: 'GENERIC',
      status: 'DONE',
      content: 'HUGE_LINE_' + 'Z'.repeat(300 * 1024)
    });
    env.writeTranscript(convId, fullLines, { full: true });

    const lite = readSessionStepDetail(convId, 5, { appDataDir: env.appDataDir, includeFull: false });
    assert.equal(lite.found, true);
    assert.equal(lite.source, 'transcript');
    assert.equal(lite.truncated, true);
    assert.equal(lite.text, 'Truncated preview...');

    const full = readSessionStepDetail(convId, 5, { appDataDir: env.appDataDir, includeFull: true });
    assert.equal(full.found, true);
    assert.equal(full.source, 'transcript_full');
    assert.equal(full.truncated, false);
    assert.equal(full.text, 'Full restored complete planner answer content!');
    assert.equal(full.thinking, 'Full restored thinking reasoning');
    assert.equal(full.toolCalls.length, 1);
    assert.equal(full.toolCalls[0].resultText, 'Full restored README content without truncation!');
    assert.equal(full.tokens.thinkingTokens, 300);

    // 验证 256KB 单步正文上限保护
    const huge = readSessionStepDetail(convId, 999, { appDataDir: env.appDataDir, includeFull: true });
    assert.equal(huge.found, true);
    assert.equal(huge.source, 'transcript_full');
    assert.equal(huge.truncated, true);
    assert.equal(huge.toolOutput.length, 256 * 1024);

    // 验证无 transcript 时降级 sqlite_only
    env.writeConvDb(dbOnlyId, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Carbon (High)', inputTokens: 4000, outputTokens: 200, stepIndices: [0] }],
      steps: [{ idx: 0, stepType: 15, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 500 } }]
    });
    const sqliteOnly = readSessionStepDetail(dbOnlyId, 0, { appDataDir: env.appDataDir, includeFull: true });
    assert.equal(sqliteOnly.found, true);
    assert.equal(sqliteOnly.source, 'sqlite_only');
    assert.equal(sqliteOnly.durationMs, 500);
    assert.equal(sqliteOnly.tokens.inputTokens, 4000);

    // 缺失步与非法参数
    assert.equal(readSessionStepDetail(dbOnlyId, 999, { appDataDir: env.appDataDir }).found, false);
    assert.equal(readSessionStepDetail('../bad', 0, { appDataDir: env.appDataDir }).found, false);
  } finally {
    env.cleanup();
  }
});

test('previewSessionFile: 正常代码/Markdown/图片预览与目录穿越/符号链接逃逸/远端路径/超限/二进制/不存在拦截', () => {
  const env = createSessionTestEnv();
  const convId = 'conv-preview';
  const siblingWs = join(env.root, 'workspace2');

  try {
    mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
    mkdirSync(siblingWs, { recursive: true });

    const codeFile = join(env.workspaceRoot, 'src', 'index.ts');
    writeFileSync(codeFile, 'export const hello = "world";\nconsole.log(hello);\n', 'utf8');
    const mdFile = join(env.workspaceRoot, 'README.md');
    writeFileSync(mdFile, '# Title\n\nBody text.\n', 'utf8');
    const bigText = join(env.workspaceRoot, 'big.log');
    writeFileSync(bigText, 'A'.repeat(MAX_PREVIEW_FILE_BYTES + 10), 'utf8');
    const binFile = join(env.workspaceRoot, 'data.txt');
    writeFileSync(binFile, Buffer.from([0x41, 0x42, 0x00, 0x43]));
    const outsideSecret = join(env.outsideRoot, 'secret.txt');
    writeFileSync(outsideSecret, 'TOP_SECRET', 'utf8');
    writeFileSync(join(siblingWs, 'prefix-trap.txt'), 'SIBLING_SECRET', 'utf8');

    const uploadDir = join(env.appDataDir, 'brain', convId, '.user_uploaded');
    mkdirSync(uploadDir, { recursive: true });
    const imgFile = join(uploadDir, 'pic.png');
    writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const bigImg = join(uploadDir, 'huge.png');
    writeFileSync(bigImg, Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES + 16, 1));

    // 1. 正常代码 / Markdown / 图片附件预览
    const pCode = previewSessionFile({
      conversationId: convId,
      filePath: 'src/index.ts',
      workspaceRoot: env.workspaceRoot,
      appDataDir: env.appDataDir
    });
    assert.equal(pCode.ok, true);
    assert.equal(pCode.kind, 'code');
    assert.equal(pCode.language, 'ts');
    assert.equal(pCode.lineCount, 3);
    assert.equal(pCode.displayPath, 'src/index.ts');

    const pMd = previewSessionFile({
      conversationId: convId,
      filePath: mdFile,
      workspaceRoot: toFileUri(env.workspaceRoot),
      appDataDir: env.appDataDir
    });
    assert.equal(pMd.ok, true);
    assert.equal(pMd.kind, 'markdown');
    assert.equal(pMd.language, 'md');

    const pImg = previewSessionFile({
      conversationId: convId,
      filePath: '.user_uploaded/pic.png',
      workspaceRoot: env.workspaceRoot,
      appDataDir: env.appDataDir
    });
    assert.equal(pImg.ok, true);
    assert.equal(pImg.kind, 'image');
    assert.equal(pImg.mimeType, 'image/png');
    assert.ok(pImg.dataUrl.startsWith('data:image/png;base64,'));

    // 2. 目录穿越与前缀陷阱拦截
    assert.equal(
      previewSessionFile({ conversationId: convId, filePath: '../outside/secret.txt', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({ conversationId: convId, filePath: '../workspace2/prefix-trap.txt', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({ conversationId: convId, filePath: outsideSecret, workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code,
      'OUT_OF_BOUNDS'
    );

    // 3. 符号链接 / Junction 逃逸拦截
    const linkDir = join(env.workspaceRoot, 'escape-link');
    symlinkSync(env.outsideRoot, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(
      previewSessionFile({ conversationId: convId, filePath: 'escape-link/secret.txt', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({ conversationId: convId, filePath: 'escape-link/missing.txt', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code,
      'OUT_OF_BOUNDS'
    );

    // 4. 远端 workspaceRoot 不当本机目录放行
    assert.equal(
      previewSessionFile({
        conversationId: convId,
        filePath: '/app/secret.txt',
        workspaceRoot: 'vscode-remote://ssh-remote+box/app',
        appDataDir: env.appDataDir
      }).code,
      'OUT_OF_BOUNDS'
    );

    // 5. 非法路径 / 不存在 / 超限 / 二进制拦截
    assert.equal(previewSessionFile({ conversationId: convId, filePath: '', workspaceRoot: env.workspaceRoot }).code, 'INVALID_PATH');
    assert.equal(previewSessionFile({ conversationId: convId, filePath: 'src\x00/index.ts', workspaceRoot: env.workspaceRoot }).code, 'INVALID_PATH');
    assert.equal(previewSessionFile({ conversationId: '../bad', filePath: 'src/index.ts', workspaceRoot: env.workspaceRoot }).code, 'INVALID_PATH');
    assert.equal(previewSessionFile({ conversationId: convId, filePath: 'src/missing.ts', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code, 'NOT_FOUND');
    assert.equal(previewSessionFile({ conversationId: convId, filePath: 'big.log', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code, 'TOO_LARGE');
    assert.equal(previewSessionFile({ conversationId: convId, filePath: '.user_uploaded/huge.png', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code, 'TOO_LARGE');
    assert.equal(previewSessionFile({ conversationId: convId, filePath: 'data.txt', workspaceRoot: env.workspaceRoot, appDataDir: env.appDataDir }).code, 'BINARY_UNSUPPORTED');
  } finally {
    env.cleanup();
  }
});

test('session-detail: 损坏 JSONL 行与缺失/损坏 DB 的 Fail-Open 降级', () => {
  const env = createSessionTestEnv();
  const convId = 'conv-corrupt';
  try {
    env.writeTranscript(convId, [
      '{not-valid-json',
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Hello still readable' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'Gemini 4 Hydrogen (Low)', input_tokens: 1200, cache_read_tokens: 0, output_tokens: 80, content: 'Recovered reply' }
    ]);

    const detail = readSessionDetail(convId, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(detail.found, true);
    assert.equal(detail.available.hasDb, false);
    assert.equal(detail.available.hasTranscript, true);
    assert.equal(detail.steps.length, 2);
    assert.equal(detail.stats.generationsCount, 1);

    const missing = readSessionDetail('nonexistent-conv', { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(missing.found, false);
  } finally {
    env.cleanup();
  }
});

test('session-detail R1 回归: C1/M8 预览边界与软链工作区、M1 WAL LRU 刷新、M4 远端隔离、M7/m4 解包与命令提取、m2 子项缩放、m5 缺省 step_index', () => {
  const env = createSessionTestEnv();
  const now = Date.now();
  const min = 60 * 1000;
  let liveDb = null;

  try {
    // 准备文件、符号链接工作区别名与逃逸链接
    mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
    writeFileSync(join(env.workspaceRoot, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(env.outsideRoot, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(env.outsideRoot, join(env.workspaceRoot, 'escape-link'), linkType);
    const wsAlias = join(env.root, 'ws-alias');
    symlinkSync(env.workspaceRoot, wsAlias, linkType);

    // [C1] 已入库会话绑定 env.workspaceRoot；子会话继承祖先工作区
    env.upsertSummary({
      conversationId: 'conv-bound',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.upsertSummary({
      conversationId: 'conv-bound-child',
      parentConversationId: 'conv-bound',
      workspaceUris: []
    });

    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound',
        filePath: 'secret.txt',
        workspaceRoot: env.outsideRoot,
        appDataDir: env.appDataDir
      }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound',
        filePath: join(env.outsideRoot, 'secret.txt'),
        workspaceRoot: env.outsideRoot,
        appDataDir: env.appDataDir
      }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound-child',
        filePath: 'secret.txt',
        workspaceRoot: env.outsideRoot,
        appDataDir: env.appDataDir
      }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound-child',
        filePath: 'src/index.ts',
        appDataDir: env.appDataDir
      }).ok,
      true
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound',
        filePath: 'src/missing-in-valid-ws.ts',
        workspaceRoot: env.workspaceRoot,
        appDataDir: env.appDataDir
      }).code,
      'NOT_FOUND'
    );

    // 省略 workspaceRoot 与远端会话传绝对 brain 路径时，brain/<id> 附件预览保持可用；远端传相对路径阻断
    const boundBrainDir = join(env.appDataDir, 'brain', 'conv-bound', '.user_uploaded');
    mkdirSync(boundBrainDir, { recursive: true });
    const boundImgPath = join(boundBrainDir, 'attach.png');
    writeFileSync(boundImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound',
        filePath: '.user_uploaded/attach.png',
        appDataDir: env.appDataDir
      }).ok,
      true
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound',
        filePath: boundImgPath,
        workspaceRoot: 'vscode-remote://ssh-remote+box/srv/app',
        appDataDir: env.appDataDir
      }).ok,
      true
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'conv-bound',
        filePath: '.user_uploaded/attach.png',
        workspaceRoot: 'vscode-remote://ssh-remote+box/srv/app',
        appDataDir: env.appDataDir
      }).code,
      'OUT_OF_BOUNDS'
    );

    assert.equal(
      previewSessionFile({
        conversationId: 'unregistered-conv',
        filePath: 'secret.txt',
        workspaceRoot: env.outsideRoot,
        appDataDir: env.appDataDir,
        allowUnboundWorkspaceRoot: false
      }).code,
      'OUT_OF_BOUNDS'
    );
    assert.equal(
      previewSessionFile({
        conversationId: 'unregistered-conv',
        filePath: join(env.outsideRoot, 'secret.txt'),
        workspaceRoot: env.outsideRoot,
        appDataDir: env.appDataDir,
        allowUnboundWorkspaceRoot: false
      }).code,
      'OUT_OF_BOUNDS'
    );

    // [M8] 工作区目录本身经 Junction/符号链接别名访问：合法文件放行，逃逸子链仍阻断
    const aliasOk = previewSessionFile({
      conversationId: 'conv-alias',
      filePath: join(wsAlias, 'src', 'index.ts'),
      workspaceRoot: wsAlias,
      appDataDir: env.appDataDir
    });
    assert.equal(aliasOk.ok, true);
    const aliasEscape = previewSessionFile({
      conversationId: 'conv-alias',
      filePath: join(wsAlias, 'escape-link', 'secret.txt'),
      workspaceRoot: wsAlias,
      appDataDir: env.appDataDir
    });
    assert.equal(aliasEscape.code, 'OUT_OF_BOUNDS');

    // [M1] WAL 模式 DB + readSessionDetail LRU 不命中旧缓存
    const walDbPath = join(env.appDataDir, 'conversations', 'conv-wal-detail.db');
    const walInit = new DatabaseSync(walDbPath);
    walInit.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ' +
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); ' +
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER DEFAULT 0, metadata BLOB, error_details BLOB, step_format TEXT DEFAULT \'\');'
    );
    walInit.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenMetadataBlob({ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 1000, cacheReadTokens: 0, stepIndex: 0 })
    );
    walInit.prepare('INSERT INTO steps VALUES (?, ?, ?, 0, ?, NULL, \'\')').run(
      0, 15, 3, buildStepMetadataBlob({ createdMs: now - 120_000, completedMs: now - 119_000 })
    );
    walInit.close();
    utimesSync(walDbPath, (now - 60_000) / 1000, (now - 60_000) / 1000);

    const detail1 = readSessionDetail('conv-wal-detail', { dataDir: env.dataDir, appDataDir: env.appDataDir, forceRefresh: false });
    assert.equal(detail1.stats.generationsCount, 1);

    liveDb = new DatabaseSync(walDbPath);
    liveDb.exec('PRAGMA wal_autocheckpoint=0;');
    liveDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 200, cacheReadTokens: 1000, stepIndex: 1 })
    );
    liveDb.prepare('INSERT INTO steps VALUES (?, ?, ?, 0, ?, NULL, \'\')').run(
      1, 15, 3, buildStepMetadataBlob({ createdMs: now - 30_000, completedMs: now - 29_000 })
    );
    utimesSync(`${walDbPath}-wal`, (now - 30_000) / 1000, (now - 30_000) / 1000);

    const detail2 = readSessionDetail('conv-wal-detail', { dataDir: env.dataDir, appDataDir: env.appDataDir, forceRefresh: false });
    assert.equal(detail2.stats.generationsCount, 2, 'WAL 写入后 readSessionDetail(forceRefresh: false) 不得命中陈旧 LRU');
    liveDb.close();
    liveDb = null;

    // [M4] 远端工作区会话不受本机 <workspace>/AGENTS.md 变更误归因
    writeFileSync(join(env.workspaceRoot, 'AGENTS.md'), '# Local v1', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceRoots: [env.workspaceRoot], now: now - 10 * min });
    writeFileSync(join(env.workspaceRoot, 'AGENTS.md'), '# Local v2 modified', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceRoots: [env.workspaceRoot], now: now - 2 * min });

    env.upsertSummary({
      conversationId: 'conv-remote-detail',
      workspaceUris: ['vscode-remote://ssh-remote+host/srv/app']
    });
    env.writeConvDb('conv-remote-detail', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 70_000, cacheReadTokens: 0, stepIndices: [0] },
        { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 72_000, cacheReadTokens: 0, stepIndices: [1] }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 3 * min, completedMs: now - 3 * min + 500 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - min, completedMs: now - min + 500 } }
      ]
    });
    const remoteDetail = readSessionDetail('conv-remote-detail', { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const remoteDrop = remoteDetail.events.find((e) => e.type === 'cache_drop');
    assert.ok(remoteDrop);
    assert.equal(remoteDrop.cause, 'upstream_eviction');

    // [M7] + [m4] + [m5]: 字符串化/双引号 args 解包、统一命令提取、以及缺省 step_index 顺序步号还原
    writeFileSync(join(env.configRoot, 'AGENTS.md'), '# Global rules\n' + 'Rule line.\n'.repeat(20), 'utf8');
    writeFileSync(join(env.configRoot, 'mcp_config.json'), JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['a.js'] } } }), 'utf8');
    mkdirSync(join(env.configRoot, 'skills', 's1'), { recursive: true });
    const skillPath = join(env.configRoot, 'skills', 's1', 'SKILL.md');
    writeFileSync(skillPath, '---\nname: s1\ndescription: s1 desc\n---\n', 'utf8');

    env.upsertSummary({
      conversationId: 'conv-m7-m5',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb('conv-m7-m5', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 20, cacheReadTokens: 0, stepIndices: [1] }
      ],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: now - 20_000, completedMs: now - 19_000 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 18_000, completedMs: now - 17_000 } }
      ]
    });
    env.writeTranscript('conv-m7-m5', [
      // 省略 step_index 验证顺序号 0、1 与 readSessionStepDetail 一致
      { type: 'USER_INPUT', content: 'hi' },
      {
        type: 'PLANNER_RESPONSE',
        content: 'running',
        tool_calls: [
          { name: 'read_file', args: JSON.stringify({ Path: skillPath }) },
          { name: 'run_command', args: { CommandLine: '"git status"' } },
          { name: 'run_command', arguments: { CommandLine: "$env:FOO='bar'; & 'C:\\Program Files\\nodejs\\node.exe' -v" } }
        ]
      }
    ]);
    const detailM7 = readSessionDetail('conv-m7-m5', { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.ok(detailM7.events.some((e) => e.type === 'skill_load' && e.meta?.skillName === 's1'));
    assert.equal(detailM7.commandActivity.executions[0].program, 'git');
    assert.equal(detailM7.commandActivity.executions[1].program, 'node');

    // [m2] effectiveLocalPrefix 裁剪时，segments[0].children 之和严格等于 effectiveLocalPrefix
    const segLocalClipped = detailM7.composition.segments.find((s) => s.key === 'prefixLocal');
    assert.ok(segLocalClipped);
    assert.ok(detailM7.composition.localPrefixTokens > 0 && detailM7.composition.localPrefixTokens <= 20);
    const childrenSum = (segLocalClipped.children || []).reduce((acc, c) => acc + c.tokens, 0);
    assert.equal(childrenSum, detailM7.composition.localPrefixTokens);

    // effectiveLocalPrefix === 0 时不挂载 children
    env.writeConvDb('conv-m2-zero', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 10, cacheReadTokens: 0, stepIndices: [1] }
      ],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: now - 10_000, completedMs: now - 9_000 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 8_000, completedMs: now - 7_000 } }
      ]
    });
    env.writeTranscript('conv-m2-zero', [
      { step_index: 0, type: 'USER_INPUT', content: 'A'.repeat(200) },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'B'.repeat(200) }
    ]);
    const detailM2Zero = readSessionDetail('conv-m2-zero', { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const segLocalZero = detailM2Zero.composition.segments.find((s) => s.key === 'prefixLocal');
    assert.equal(detailM2Zero.composition.localPrefixTokens, 0);
    assert.equal(segLocalZero.children, undefined);

    // [m5] readSessionStepDetail 能定位无 step_index 字段的行
    const stepNoIdx = readSessionStepDetail('conv-m7-m5', 1, { appDataDir: env.appDataDir });
    assert.equal(stepNoIdx.found, true);
    assert.equal(stepNoIdx.source, 'transcript');
    assert.equal(stepNoIdx.text, 'running');
  } finally {
    try { liveDb?.close(); } catch { /* noop */ }
    env.cleanup();
  }
});

test('session-detail R2 回归: R2-M1 JSON 文件读写编辑行数统计与 R2-M2 屏蔽 PLANNER_RESPONSE 信号', () => {
  const env = createSessionTestEnv();
  const now = Date.now();
  const min = 60 * 1000;

  try {
    // [R2-M1] write_file / edit_file 操作合法 JSON 内容时不可误解析成对象导致行数归零，同时兼容双引号 JSON 字符串 edits
    const pkgPath = join(env.workspaceRoot, 'package.json');
    writeFileSync(pkgPath, '{"a": 1}\n', 'utf8');
    env.upsertSummary({
      conversationId: 'conv-r2-m1',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb('conv-r2-m1', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 1000, cacheReadTokens: 0, stepIndices: [1] }
      ],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: now - 10_000, completedMs: now - 9000 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 8000, completedMs: now - 7000 } }
      ]
    });
    env.writeTranscript('conv-r2-m1', [
      { step_index: 0, type: 'USER_INPUT', content: 'update json' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'updated',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              Path: 'package.json',
              Content: '{\n  "name": "app",\n  "version": "1.0.0"\n}'
            }
          },
          {
            name: 'edit_file',
            args: {
              Path: 'package.json',
              Target: '{"a": 1}',
              Replacement: '{\n  "a": 1,\n  "b": 2\n}'
            }
          },
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              edits: '"[{\\"path\\":\\"src/a.js\\",\\"hunks\\":[{\\"target\\":\\"a\\",\\"replacement\\":\\"a\\\\nb\\"}]}]"'
            }
          }
        ]
      }
    ]);

    const d1 = readSessionDetail('conv-r2-m1', { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const pkgActivity = d1.fileActivity.find((f) => f.displayPath === 'package.json');
    assert.ok(pkgActivity);
    assert.equal(pkgActivity.writes, 1);
    assert.equal(pkgActivity.edits, 1);
    assert.equal(pkgActivity.linesAdded, 8, 'write_file(4行) + edit_file(4行) 应累计为 8 行');
    assert.equal(pkgActivity.linesRemoved, 1, 'edit_file 替换 1 行应累计删除 1 行');

    const fastEditActivity = d1.fileActivity.find((f) => f.displayPath === 'src/a.js');
    assert.ok(fastEditActivity);
    assert.equal(fastEditActivity.edits, 1);
    assert.equal(fastEditActivity.linesAdded, 1);
    assert.equal(fastEditActivity.linesRemoved, 0);

    // [R2-M2] 会话 A：PLANNER_RESPONSE 正文包含 <USER_SETTINGS_CHANGE> 时不发 settings_change 事件且不屏蔽 unexpectedDrops
    env.upsertSummary({
      conversationId: 'conv-r2-m2-settings',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb('conv-r2-m2-settings', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80_000, cacheReadTokens: 0, stepIndices: [0] },
        { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 85_000, cacheReadTokens: 0, stepIndices: [2] }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 3 * min, completedMs: now - 3 * min + 500 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 2 * min, completedMs: now - 2 * min + 500 } },
        { idx: 2, stepType: 15, status: 3, timings: { createdMs: now - min, completedMs: now - min + 500 } }
      ]
    });
    env.writeTranscript('conv-r2-m2-settings', [
      { step_index: 0, type: 'PLANNER_RESPONSE', content: 'gen 0' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: '这里引用了 <USER_SETTINGS_CHANGE> 文本示例' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'gen 1' }
    ]);

    const resSettings = readSessionDetail('conv-r2-m2-settings', { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(resSettings.events.some((e) => e.type === 'settings_change'), false);
    const dropA = resSettings.events.find((e) => e.type === 'cache_drop');
    assert.ok(dropA);
    assert.equal(dropA.cause, 'upstream_eviction');
    assert.equal(resSettings.stats.unexpectedDrops, 1);

    // [R2-M2] 会话 B：两代之间仅含带 media 的 PLANNER_RESPONSE 时不得归因 image_attachment
    const imgDir = join(env.appDataDir, 'brain', 'conv-r2-m2-media', '.user_uploaded');
    mkdirSync(imgDir, { recursive: true });
    const imgPath = join(imgDir, 'generated.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    env.upsertSummary({
      conversationId: 'conv-r2-m2-media',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb('conv-r2-m2-media', {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80_000, cacheReadTokens: 0, stepIndices: [0] },
        { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 85_000, cacheReadTokens: 0, stepIndices: [2] }
      ],
      steps: [
        { idx: 0, stepType: 15, status: 3, timings: { createdMs: now - 3 * min, completedMs: now - 3 * min + 500 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: now - 2 * min, completedMs: now - 2 * min + 500 } },
        { idx: 2, stepType: 15, status: 3, timings: { createdMs: now - min, completedMs: now - min + 500 } }
      ]
    });
    env.writeTranscript('conv-r2-m2-media', [
      { step_index: 0, type: 'PLANNER_RESPONSE', content: 'gen 0' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'generated image', media: [{ path: imgPath, mimeType: 'image/png' }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'gen 1' }
    ]);

    const resMedia = readSessionDetail('conv-r2-m2-media', { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const dropB = resMedia.events.find((e) => e.type === 'cache_drop');
    assert.ok(dropB);
    assert.equal(dropB.cause, 'upstream_eviction');
  } finally {
    env.cleanup();
  }
});

test('session-detail 终审回归: Critical-1 拦截 "."/尾部点空格/保留设备名及指向 brain 外部的符号链接', () => {
  const env = createSessionTestEnv();
  try {
    const otherImgDir = join(env.appDataDir, 'brain', 'other-conv', '.user_uploaded');
    mkdirSync(otherImgDir, { recursive: true });
    writeFileSync(join(otherImgDir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    for (const badConvId of ['.', '. ', ' . ', 'con', 'a:b']) {
      const res = previewSessionFile({
        conversationId: badConvId,
        filePath: 'other-conv/.user_uploaded/pic.png',
        appDataDir: env.appDataDir
      });
      assert.equal(res.ok, false, `conversationId=${JSON.stringify(badConvId)} 应被拦截`);
      assert.equal(res.code, 'INVALID_PATH');
    }

    // brain/<convId> 为指向 brain/ 外部的符号链接/Junction 时，必须返回 OUT_OF_BOUNDS
    writeFileSync(join(env.outsideRoot, 'brain-escape.txt'), 'ESCAPED_BRAIN', 'utf8');
    const escapeBrainDir = join(env.appDataDir, 'brain', 'conv-brain-escape');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(env.outsideRoot, escapeBrainDir, linkType);

    const escapeRes = previewSessionFile({
      conversationId: 'conv-brain-escape',
      filePath: 'brain-escape.txt',
      appDataDir: env.appDataDir
    });
    assert.equal(escapeRes.ok, false);
    assert.equal(escapeRes.code, 'OUT_OF_BOUNDS');
  } finally {
    env.cleanup();
  }
});
