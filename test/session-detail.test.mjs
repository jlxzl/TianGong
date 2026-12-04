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
import { setRuntimePricingRates } from '../src/core/models.mjs';
import { scanPrefixFingerprintsOnce } from '../src/core/prefix-fingerprint.mjs';
import { parseModelsDevCatalog } from '../src/core/pricing-store.mjs';
import {
  previewSessionFile,
  readSessionDelta,
  readSessionDetail,
  readSessionDetailAsync,
  readSessionHistory,
  readSessionOverviewCard,
  readSessionStepDetail
} from '../src/core/session-detail.mjs';
import {
  createColdReadGate,
  foldLargeTranscriptIfNeeded,
  readImageDimensionsFromFile
} from '../src/core/session-fold-worker.mjs';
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

    // Stats 校验（Defect 2：prefix_rule_changed 属已归因重建，不计入 unexpectedDrops）
    assert.equal(stepDetailRes.stats.turnsCount, 2);
    assert.equal(stepDetailRes.stats.generationsCount, 4);
    assert.equal(stepDetailRes.stats.stepsCount, 15);
    assert.equal(stepDetailRes.stats.uncachedInputTokens, 215_000);
    assert.equal(stepDetailRes.stats.cacheReadTokens, 70_000);
    assert.equal(stepDetailRes.stats.thinkingTokens, 1400);
    assert.equal(stepDetailRes.stats.answerTokens, 1300);
    assert.equal(stepDetailRes.stats.unexpectedDrops, 0);
    assert.equal(stepDetailRes.stats.unexpectedWasteUsd, 0);
    assert.ok(stepDetailRes.stats.estimatedCostUsd > 0);
    assert.equal(stepDetailRes.stats.avgTtftMs, 675);
    assert.equal(stepDetailRes.stats.avgStreamingMs, 1075);
    assert.ok(typeof stepDetailRes.stats.avgTps === 'number' && stepDetailRes.stats.avgTps > 0);
    assert.equal(stepDetailRes.stats.idleWaitMs, 0);
    assert.ok(stepDetailRes.stats.activeDurationMs >= stepDetailRes.stats.totalDurationMs);
    assert.ok(Array.isArray(stepDetailRes.stats.timingSpans) && stepDetailRes.stats.timingSpans.length > 0);
    assert.ok(Array.isArray(stepDetailRes.stats.toolSummary) && stepDetailRes.stats.toolSummary.length >= 4);
    // step 7 无 completedMs（durationMs=null）不得产生 NaN
    assert.equal(Number.isFinite(stepDetailRes.stats.toolDurationMs), true);
    assert.ok(stepDetailRes.stats.toolDurationMs >= 950);

    // Composition 校验（prefixLocal + prefixHost = staticPrefixTotalTokens + 历史快照 + 压缩预留线）
    const comp = stepDetailRes.composition;
    assert.equal(comp.authoritativeUsedTokens, 55_000);
    assert.equal(comp.contextMaxTokens, 1_000_000);
    assert.equal(comp.fillPct, 5.5);
    assert.ok(comp.localPrefixTokens > 0);
    assert.equal(comp.localPrefixTokens + comp.hostPrefixTokens, comp.staticPrefixTotalTokens);
    assert.equal(comp.prefixSnapshotSource, 'historical');
    assert.equal(comp.compactThresholdTokens, 800_000);
    assert.equal(comp.reservedOutputTokens, 65_536);
    assert.equal(comp.headroomTokens, 745_000);
    assert.equal(comp.nativeBreakdown.length, 2);
    assert.equal(comp.segments.some((s) => s.key === 'free' && s.tokens === 945_000), true);

    // Step vs Turn Timeline + Milestones 校验
    assert.equal(stepDetailRes.timeline.length, 4);
    assert.equal(turnDetailRes.timeline.length, 2);
    assert.equal(turnDetailRes.timeline[0].summaryLines.length, 3);
    assert.equal(turnDetailRes.timeline[1].totalCtxTokens, 55_000);
    assert.ok(stepDetailRes.timeline.some((pt) => pt.milestones.some((m) => m.kind === 'longest')));
    assert.ok(stepDetailRes.timeline.some((pt) => pt.milestones.some((m) => m.kind === 'largest_growth')));
    assert.ok(stepDetailRes.timeline.some((pt) => pt.milestones.some((m) => m.kind === 'compaction')));
    assert.ok(stepDetailRes.timeline.some((pt) => pt.milestones.some((m) => m.kind === 'model_switch')));

    // Events 校验（含独立 prefix_change 事件与掉缓存精确文件级归因）
    const prefixChangeEv = stepDetailRes.events.find((e) => e.type === 'prefix_change');
    assert.ok(prefixChangeEv, '应生成独立的 prefix_change 事件');
    assert.ok(Array.isArray(prefixChangeEv.changedFiles) && prefixChangeEv.changedFiles.length > 0);
    assert.equal(typeof prefixChangeEv.deltaTokens, 'number');
    const dropEvents = stepDetailRes.events.filter((e) => e.type === 'cache_drop');
    assert.ok(dropEvents.length >= 2);
    const ruleDrop = dropEvents.find((e) => e.cause === 'prefix_rule_changed');
    assert.ok(ruleDrop, '应检测到工作区 AGENTS.md 变更引起的 prefix_rule_changed');
    assert.equal(ruleDrop.severity, 'warn');
    assert.equal(ruleDrop.attribution.changedFiles[0].displayPath, '<workspace>/AGENTS.md');
    assert.ok(stepDetailRes.events.some((e) => e.type === 'skill_load'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'subagent_spawn'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'settings_change'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'compaction'));
    assert.ok(stepDetailRes.events.some((e) => e.type === 'model_switch'));

    // FileActivity + operations[] 校验
    const appActivity = stepDetailRes.fileActivity.find((f) => f.name === 'app.ts');
    assert.ok(appActivity);
    assert.equal(appActivity.edits, 2);
    assert.equal(appActivity.reads, 1);
    assert.equal(appActivity.linesAdded, 3);
    assert.equal(appActivity.linesRemoved, 2);
    assert.equal(appActivity.previewable, true);
    assert.equal(appActivity.operations.length, 3);

    const newFileActivity = stepDetailRes.fileActivity.find((f) => f.name === 'new.ts');
    assert.ok(newFileActivity);
    assert.equal(newFileActivity.writes, 1);
    assert.equal(newFileActivity.linesAdded, 3);
    assert.equal(newFileActivity.operations[0].op, 'write');

    const shotActivity = stepDetailRes.fileActivity.find((f) => f.name === 'shot.png');
    assert.ok(shotActivity);
    assert.equal(shotActivity.images, 1);
    assert.equal(shotActivity.previewable, true);
    assert.equal(shotActivity.operations[0].op, 'image');

    // CommandActivity 校验
    assert.equal(stepDetailRes.commandActivity.totalCommands, 2);
    assert.equal(stepDetailRes.commandActivity.errorCount, 1);
    assert.equal(stepDetailRes.commandActivity.slowCount, 0);
    assert.equal(stepDetailRes.commandActivity.backgroundCount, 0);
    assert.equal(stepDetailRes.commandActivity.attention.length, 1);
    assert.equal(stepDetailRes.commandActivity.attention[0].program, 'npm');
    const gitExec = stepDetailRes.commandActivity.executions.find((c) => c.program === 'git');
    assert.ok(gitExec);
    assert.equal(gitExec.exitCode, 0);
    assert.equal(gitExec.status, 'ok');
    assert.equal(gitExec.durationMs, 150);
    assert.equal(gitExec.hasOutput, true);
    assert.ok(gitExec.outputPreview.includes('README.md'));
    const npmExec = stepDetailRes.commandActivity.executions.find((c) => c.program === 'npm');
    assert.ok(npmExec);
    assert.equal(npmExec.exitCode, 1);
    assert.equal(npmExec.status, 'error');
    assert.equal(npmExec.durationMs, 500);
    assert.equal(stepDetailRes.pagination.payloadTrimmed, false);
    assert.equal(stepDetailRes.pagination.stepsTotal, 15);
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

function buildPngHeaderBuffer(width, height) {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  Buffer.from('IHDR', 'ascii').copy(buf, 12);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('session-detail 增强与缺陷修复: view_file / fast_apply_edits create / tool_call_id 乱序配对 / 图片尺寸估算 / 未定价模型 / TPS与Idle剥离 / 命令增强', () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 2, 9, 0, 0);
  const convId = 'conv-enhancements';

  try {
    // 配置本地 MCP 插件，验证 toolSummary 来源归属
    mkdirSync(join(env.configRoot, 'plugins', 'fast-tools'), { recursive: true });
    writeFileSync(
      join(env.configRoot, 'plugins', 'fast-tools', 'plugin.json'),
      JSON.stringify({ name: 'fast-tools', version: '1.0.0' }),
      'utf8'
    );
    writeFileSync(
      join(env.configRoot, 'plugins', 'fast-tools', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'agy-fast': { command: 'node', args: ['srv.js'] } } }),
      'utf8'
    );

    mkdirSync(join(env.configRoot, 'skills', 'beta-skill'), { recursive: true });
    const betaSkillPath = join(env.configRoot, 'skills', 'beta-skill', 'SKILL.md');
    writeFileSync(betaSkillPath, '---\nname: beta-skill\ndescription: beta\n---\n', 'utf8');

    const imgDir = join(env.appDataDir, 'brain', convId, '.user_uploaded');
    mkdirSync(imgDir, { recursive: true });
    const realPngPath = join(imgDir, 'real-1536x768.png');
    writeFileSync(realPngPath, buildPngHeaderBuffer(1536, 768));

    const longOut = 'OUT_LINE_'.repeat(300); // > 2048 字符
    env.upsertSummary({
      conversationId: convId,
      title: '增强能力综合测试',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });

    env.writeConvDb(convId, {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (High)',
          inputTokens: 60_000,
          cacheReadTokens: 0,
          outputTokens: 500,
          ttftMs: 500,
          streamingMs: 1000, // 500 tok/s
          stepIndices: [1]
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Neon (High)',
          inputTokens: 65_000,
          cacheReadTokens: 0,
          outputTokens: 600,
          ttftMs: 300,
          streamingMs: 1, // 600,000 tok/s 异常值，应被 TPS 过滤
          stepIndices: [6]
        },
        {
          idx: 2,
          modelName: 'mystery-unpriced-v9',
          inputTokens: 20_000,
          cacheReadTokens: 0,
          outputTokens: 400,
          ttftMs: 400,
          streamingMs: 2000, // 200 tok/s
          stepIndices: [8]
        }
      ],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 100 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: baseTs + 200, completedMs: baseTs + 1700 } },
        { idx: 2, stepType: 132, status: 4, timings: { createdMs: baseTs + 1800, completedMs: baseTs + 13_800 }, errorDetails: Buffer.from('fail') },
        { idx: 3, stepType: 132, status: 3, timings: { createdMs: baseTs + 13_900, completedMs: baseTs + 14_200 } },
        { idx: 4, stepType: 132, status: 3, timings: { createdMs: baseTs + 14_300, completedMs: baseTs + 14_500 } },
        // 在 step 4 (14_500) 与 step 5 (194_500) 之间制造 180_000ms (3分钟) 人工等待间隔 >= 120_000ms
        { idx: 5, stepType: 14, status: 3, timings: { createdMs: baseTs + 194_500, completedMs: baseTs + 194_600 } },
        { idx: 6, stepType: 15, status: 3, timings: { createdMs: baseTs + 194_700, completedMs: baseTs + 195_100 } },
        { idx: 7, stepType: 14, status: 3, timings: { createdMs: baseTs + 196_000, completedMs: baseTs + 196_100 } },
        { idx: 8, stepType: 15, status: 3, timings: { createdMs: baseTs + 196_200, completedMs: baseTs + 198_600 } }
      ]
    });

    env.writeTranscript(convId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(baseTs + 100).toISOString(),
        content: 'Inspect image and run commands.',
        media: [{ mime_type: 'image/png', uri: realPngPath }]
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 1700).toISOString(),
        model: 'Gemini 4 Neon (High)',
        content: 'Running view_file, fast_apply_edits create, and parallel commands.',
        tool_calls: [
          {
            id: 'call-view',
            name: 'view_file',
            args: { AbsolutePath: betaSkillPath }
          },
          {
            tool_call_id: 'call-cmd-fast',
            name: 'run_command',
            args: { CommandLine: 'node --version', Cwd: env.workspaceRoot, WaitMsBeforeAsync: 500 }
          },
          {
            call_id: 'call-cmd-slow',
            name: 'run_command',
            args: { CommandLine: 'npm run build', Cwd: env.workspaceRoot, IsDaemon: false }
          }
        ]
      },
      // 故意乱序返回 GENERIC：call-cmd-slow 先返回，call-cmd-fast 后返回
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'ERROR',
        tool_call_id: 'call-cmd-slow',
        created_at: new Date(baseTs + 13_800).toISOString(),
        content: `Command exited with code 2.\n${longOut}`,
        error: true
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        call_id: 'call-cmd-fast',
        created_at: new Date(baseTs + 14_200).toISOString(),
        content: 'Command exited with code 0.\nv22.0.0'
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        id: 'call-view',
        created_at: new Date(baseTs + 14_500).toISOString(),
        content: 'skill content'
      },
      {
        step_index: 5,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(baseTs + 194_600).toISOString(),
        content: 'Create new file with fast_apply_edits and attach image.',
        media: [{ mime_type: 'image/png', uri: realPngPath }]
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 195_100).toISOString(),
        model: 'Gemini 4 Neon (High)',
        content: 'Creating file.',
        tool_calls: [
          {
            name: 'mcp_agy-fast_fast_apply_edits',
            args: {
              cwd: env.workspaceRoot,
              edits: [
                {
                  path: 'src/created-by-fast.ts',
                  create: 'line1\nline2\nline3\nline4'
                }
              ]
            }
          }
        ]
      },
      {
        step_index: 7,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(baseTs + 196_100).toISOString(),
        content: 'Try unpriced model.'
      },
      {
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(baseTs + 198_600).toISOString(),
        model: 'mystery-unpriced-v9',
        content: 'Done with unpriced model.'
      }
    ]);

    const detail = readSessionDetail(convId, { dataDir: env.dataDir, appDataDir: env.appDataDir, granularity: 'step' });
    assert.equal(detail.found, true);

    // 1. view_file + skill_load + fast_apply_edits create
    const skillActivity = detail.fileActivity.find((f) => f.name === 'SKILL.md');
    assert.ok(skillActivity);
    assert.equal(skillActivity.reads, 1);
    assert.equal(skillActivity.operations[0].toolName, 'view_file');
    assert.ok(detail.events.some((e) => e.type === 'skill_load' && e.meta?.skillName === 'beta-skill'));

    const createdFast = detail.fileActivity.find((f) => f.name === 'created-by-fast.ts');
    assert.ok(createdFast);
    assert.equal(createdFast.writes, 1);
    assert.equal(createdFast.linesAdded, 4);
    assert.equal(createdFast.operations[0].op, 'write');
    assert.equal(createdFast.operations[0].detail, 'create');

    // 2. tool_call_id 乱序配对（readSessionDetail 命令状态 + readSessionStepDetail resultText）
    const buildCmd = detail.commandActivity.executions.find((c) => c.program === 'npm');
    const nodeCmd = detail.commandActivity.executions.find((c) => c.program === 'node');
    assert.ok(buildCmd && nodeCmd);
    assert.equal(buildCmd.status, 'error');
    assert.equal(buildCmd.exitCode, 2);
    assert.equal(buildCmd.isSlow, true);
    assert.equal(buildCmd.isBackground, false);
    assert.equal(buildCmd.outputPreview.length, 512, '首屏命令 outputPreview 应截断至 <= 512 字符');
    assert.equal(nodeCmd.status, 'ok');
    assert.equal(nodeCmd.exitCode, 0);
    assert.equal(nodeCmd.isBackground, true, 'WaitMsBeforeAsync <= 500 应标记为后台命令');
    assert.equal(detail.commandActivity.slowCount, 1);
    assert.equal(detail.commandActivity.backgroundCount, 1);
    assert.equal(detail.commandActivity.attention[0].program, 'npm');

    const step1Detail = readSessionStepDetail(convId, 1, { appDataDir: env.appDataDir });
    assert.equal(step1Detail.toolCalls[0].name, 'view_file');
    assert.equal(step1Detail.toolCalls[0].resultText, 'skill content');
    assert.equal(step1Detail.toolCalls[1].id, 'call-cmd-fast');
    assert.ok(step1Detail.toolCalls[1].resultText.includes('v22.0.0'));
    assert.equal(step1Detail.toolCalls[2].id, 'call-cmd-slow');
    assert.equal(step1Detail.toolCalls[2].isError, true);

    // 3. 图片尺寸精确估算（1536x768 -> 516 tokens）
    const step0Summary = detail.steps.find((s) => s.stepIndex === 0);
    assert.ok(step0Summary);
    assert.ok(step0Summary.estimatedTokens < 600, `实际 1536x768 PNG 应按 516 + 文本估算，而非 1200，实际 ${step0Summary.estimatedTokens}`);

    // 4. toolSummary + 插件 MCP 来源解析
    const mcpSummary = detail.stats.toolSummary.find((t) => t.name === 'mcp_agy-fast_fast_apply_edits');
    assert.ok(mcpSummary);
    assert.equal(mcpSummary.source, '插件:fast-tools (MCP:agy-fast)');
    assert.equal(mcpSummary.count, 1);
    assert.ok(mcpSummary.sampleArgKeys.includes('edits'));

    // 5. 未定价模型统计
    assert.equal(detail.stats.unpricedCalls, 1);
    assert.deepEqual(detail.stats.unpricedModels, ['mystery-unpriced-v9']);
    assert.ok(detail.stats.pricingNote.includes('mystery-unpriced-v9'));

    // 6. TPS 异常值过滤 + Idle Carve + timingSpans + image_attachment 不计入 unexpectedDrops
    assert.equal(detail.timeline[0].tps, 500);
    assert.equal(detail.timeline[1].tps, null, '600,000 tok/s 异常值应被过滤');
    assert.equal(detail.timeline[2].tps, 200);
    assert.equal(detail.stats.idleWaitMs, 180_000);
    assert.ok(detail.timeline[1].idleWaitMs === 180_000);
    assert.ok(detail.stats.timingSpans.some((s) => s.kind === 'idle' && s.durationMs === 180_000));
    assert.ok(detail.stats.activeDurationMs < 30_000, 'activeDurationMs 不应包含 180s idleWaitMs');
    const imgDrop = detail.events.find((e) => e.type === 'cache_drop' && e.cause === 'image_attachment');
    assert.ok(imgDrop);
    assert.equal(imgDrop.severity, 'warn');
    assert.equal(detail.stats.unexpectedDrops, 0);

    // 验证全量历史命令保留 2048 字符 outputPreview
    const cmdHist = readSessionHistory(convId, { part: 'commands', dataDir: env.dataDir, appDataDir: env.appDataDir });
    const fullNpmCmd = cmdHist.items.find((c) => c.program === 'npm');
    assert.equal(fullNpmCmd.outputPreview.length, 2048);
  } finally {
    env.cleanup();
  }
});

test('readSessionDelta / readSessionHistory / readSessionOverviewCard 新 API 契约与压缩边界快照测试', () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 2, 11, 0, 0);
  const convId = 'conv-three-apis';

  try {
    env.upsertSummary({
      conversationId: convId,
      title: '三新接口测试',
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb(convId, {
      generations: [
        { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 60_000, cacheReadTokens: 0, outputTokens: 200, contextMaxTokens: 200_000, stepIndices: [1] },
        { idx: 1, modelName: 'Gemini 4 Neon (High)', inputTokens: 65_000, cacheReadTokens: 0, outputTokens: 300, contextMaxTokens: 200_000, stepIndices: [4] },
        { idx: 2, modelName: 'Gemini 4 Neon (High)', inputTokens: 20_000, cacheReadTokens: 10_000, outputTokens: 150, contextMaxTokens: 200_000, stepIndices: [6] }
      ],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 50 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: baseTs + 100, completedMs: baseTs + 800 } },
        { idx: 2, stepType: 132, status: 3, timings: { createdMs: baseTs + 900, completedMs: baseTs + 1000 } },
        { idx: 3, stepType: 14, status: 3, timings: { createdMs: baseTs + 5000, completedMs: baseTs + 5050 } },
        { idx: 4, stepType: 15, status: 3, timings: { createdMs: baseTs + 5100, completedMs: baseTs + 5900 } },
        { idx: 5, stepType: 23, status: 3, timings: { createdMs: baseTs + 8000, completedMs: baseTs + 8100 } },
        { idx: 6, stepType: 15, status: 3, timings: { createdMs: baseTs + 9000, completedMs: baseTs + 9600 } }
      ]
    });
    env.writeTranscript(convId, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Turn 1 user prompt.' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Neon (High)',
        content: 'Turn 1 answer.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo hi', Cwd: env.workspaceRoot } }]
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\nhi' },
      { step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'Turn 2 user prompt.' },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Neon (High)',
        content: 'Turn 2 answer.',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash' } }]
      },
      { step_index: 5, type: 'CHECKPOINT', status: 'DONE', content: 'Compacted context summary.' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'Gemini 4 Neon (High)', content: 'Post compaction reply.' }
    ]);

    // 1. readSessionDelta：step 模式 + turn 模式 + 压缩边界
    const deltaStep = readSessionDelta(convId, { seq: 4, baseMode: 'step', dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(deltaStep.found, true);
    assert.equal(deltaStep.seq, 4);
    assert.equal(deltaStep.baseSeq, 1);
    assert.deepEqual(deltaStep.addedSteps.map((s) => s.stepIndex), [2, 3, 4]);
    assert.deepEqual(deltaStep.removedSteps, []);
    assert.equal(deltaStep.netDeltaTokens, deltaStep.tokenUp - deltaStep.tokenDown);
    assert.equal(deltaStep.netDeltaTokens, deltaStep.totalTokens - deltaStep.baseTotalTokens);

    const deltaTurn = readSessionDelta(convId, { seq: 4, baseMode: 'turn', dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(deltaTurn.baseSeq, 2); // Turn 1 末步
    assert.deepEqual(deltaTurn.addedSteps.map((s) => s.stepIndex), [3, 4]);

    const deltaCompacted = readSessionDelta(convId, { seq: 6, baseSeq: 4, dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.deepEqual(deltaCompacted.snapshotSteps.map((s) => s.stepIndex), [5, 6]);
    assert.deepEqual(deltaCompacted.addedSteps.map((s) => s.stepIndex), [5, 6]);
    assert.deepEqual(deltaCompacted.removedSteps.map((s) => s.stepIndex), [0, 1, 2, 3, 4]);
    assert.ok(deltaCompacted.tokenDown > 0);
    assert.equal(deltaCompacted.netDeltaTokens, deltaCompacted.totalTokens - deltaCompacted.baseTotalTokens);
    const catSum = deltaCompacted.categoryDiffs.reduce((s, c) => s + c.deltaTokens, 0);
    assert.equal(catSum, deltaCompacted.netDeltaTokens);

    assert.equal(readSessionDelta('../bad', { seq: 0 }).found, false);

    // 2. readSessionHistory：游标分页无遗漏
    const page1 = readSessionHistory(convId, { part: 'steps', limit: 3, dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(page1.found, true);
    assert.equal(page1.total, 7);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(page1.items.map((s) => s.stepIndex), [4, 5, 6]);
    assert.equal(page1.nextBeforeStepIndex, 4);

    const page2 = readSessionHistory(convId, { part: 'steps', beforeStepIndex: page1.nextBeforeStepIndex, limit: 3, dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.deepEqual(page2.items.map((s) => s.stepIndex), [1, 2, 3]);
    assert.equal(page2.hasMore, true);

    const page3 = readSessionHistory(convId, { part: 'steps', beforeStepIndex: page2.nextBeforeStepIndex, limit: 3, dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.deepEqual(page3.items.map((s) => s.stepIndex), [0]);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.nextBeforeStepIndex, null);

    const evtHist = readSessionHistory(convId, { part: 'events', limit: 10, dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(evtHist.found, true);
    assert.ok(evtHist.total >= 2);
    assert.equal(evtHist.part, 'events');

    // 3. readSessionOverviewCard
    const card = readSessionOverviewCard(convId, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(card.found, true);
    assert.equal(card.usedTokens, 30_000);
    assert.equal(card.maxTokens, 200_000);
    assert.equal(card.freeTokens, 170_000);
    assert.equal(card.fillPct, 15);
    assert.equal(card.unexpectedDrops, 1); // gen 1 无外部/本地诱因 -> upstream_eviction
    assert.equal(card.counts.tools, 2);
    assert.equal(card.counts.commands, 1);
    assert.equal(card.counts.subagents, 1);
    assert.equal('recentBars' in card, false, '概览卡不应再返回已移除的 recentBars 微柱字段');
    assert.ok(Array.isArray(card.segments) && card.segments.length >= 1, '应返回按类目拆分的 segments 构成');
    assert.equal(card.segments.some((s) => s.key === 'free'), false, 'segments 不应混入 free 可用空间');
    for (let i = 1; i < card.segments.length; i += 1) {
      assert.ok(card.segments[i - 1].tokens >= card.segments[i].tokens, 'segments 应按 tokens 降序排列');
    }
    assert.equal(readSessionOverviewCard('../bad').found, false);
  } finally {
    env.cleanup();
  }
});

test('readSessionDetail 大会话首屏尾部窗口 + 4MB 预算守卫裁剪 + readSessionHistory 完整回溯', () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 2, 13, 0, 0);
  const convId = 'conv-huge-budget';

  try {
    const dbSteps = [];
    const trLines = [];
    const totalSteps = 660;
    const hugeOut = 'CMD_OUT_'.repeat(220); // ~1760 字符
    const targetFile = join(env.workspaceRoot, 'src', 'hot.ts');

    for (let i = 0; i < totalSteps; i++) {
      const ts = baseTs + i * 2000;
      if (i % 3 === 0) {
        dbSteps.push({ idx: i, stepType: 15, status: 3, timings: { createdMs: ts, completedMs: ts + 300 } });
        trLines.push({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'Gemini 4 Hydrogen (Low)',
          content: `Step ${i} planner reasoning summary ${'X'.repeat(280)}`,
          tool_calls: [
            { name: 'run_command', args: { CommandLine: `echo step-${i}`, Cwd: env.workspaceRoot } },
            { name: 'edit_file', args: { Path: targetFile, Target: 'a', Replacement: 'a\nb' } }
          ]
        });
      } else {
        dbSteps.push({ idx: i, stepType: 132, status: 3, timings: { createdMs: ts, completedMs: ts + 100 } });
        trLines.push({
          step_index: i,
          type: 'GENERIC',
          status: 'DONE',
          content: `Command exited with code 0.\n${hugeOut}`
        });
      }
    }

    env.upsertSummary({
      conversationId: convId,
      title: '超长会话体积守卫测试',
      stepCount: totalSteps,
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb(convId, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 40_000, cacheReadTokens: 10_000, outputTokens: 2000, stepIndices: [0] }],
      steps: dbSteps
    });
    env.writeTranscript(convId, trLines);

    // 1. 默认首屏尾部窗口（steps<=400, commands<=300, opsPerFile<=30, preview<=240, outputPreview<=512, timingSpans<=600）
    const defaultRes = readSessionDetail(convId, { dataDir: env.dataDir, appDataDir: env.appDataDir, granularity: 'step' });
    assert.equal(defaultRes.found, true);
    assert.equal(defaultRes.stats.stepsCount, totalSteps);
    assert.equal(defaultRes.steps.length, 400);
    assert.ok(defaultRes.steps.every((s) => s.preview.length <= 240));
    assert.ok(defaultRes.stats.timingSpans.length <= 600);
    assert.equal(defaultRes.pagination.stepsTotal, totalSteps);
    assert.equal(defaultRes.pagination.stepsTruncated, true);
    assert.equal(defaultRes.pagination.stepsNextBefore, 260);
    assert.equal(defaultRes.fileActivity[0].edits, 220);
    assert.equal(defaultRes.fileActivity[0].operations.length, 30);
    assert.ok(defaultRes.commandActivity.executions.every((c) => c.outputPreview.length <= 512));

    // 2. 紧缩体积预算守卫（强制触发多阶段渐进裁剪，确保响应严格 <= maxResponseBytes）
    const tightBudget = 32 * 1024;
    const trimmedRes = readSessionDetail(convId, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      granularity: 'step',
      maxResponseBytes: tightBudget
    });
    const actualBytes = Buffer.byteLength(JSON.stringify(trimmedRes), 'utf8');
    assert.ok(actualBytes <= tightBudget, `裁剪后体积 ${actualBytes} 必须 <= ${tightBudget}`);
    assert.equal(trimmedRes.pagination.payloadTrimmed, true);
    assert.equal(trimmedRes.stats.stepsCount, totalSteps, '裁剪后统计总量仍须为全会话精准值');

    // 3. 通过 readSessionHistory 无遗漏翻页取回早期步骤与完整文件操作日志（上限 200）
    const olderPage = readSessionHistory(convId, {
      part: 'steps',
      beforeStepIndex: defaultRes.pagination.stepsNextBefore,
      limit: 300,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    });
    assert.equal(olderPage.items.length, 260);
    assert.equal(olderPage.items[0].stepIndex, 0);
    assert.equal(olderPage.items[259].stepIndex, 259);
    assert.equal(olderPage.hasMore, false);

    const fileHist = readSessionHistory(convId, {
      part: 'files',
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    });
    assert.equal(fileHist.items[0].operations.length, 200);
  } finally {
    env.cleanup();
  }
});

test('session-fold-worker: createColdReadGate 优先级与堆高水位退避 / foldLargeTranscriptIfNeeded Worker与主线程回退 / readImageDimensionsFromFile', async () => {
  const env = createSessionTestEnv();
  const convId = 'conv-worker-fold';

  try {
    // 1. 冷读门禁：前台优先于后台 + maxWaiting 淘汰后台 + 堆水位退避防 OOM
    const order = [];
    let releaseFirst;
    const gate = createColdReadGate({
      maxWaiting: 3,
      heapHighWaterRatio: 2 / 3,
      backoffMs: 10,
      maxBackoffRetries: 1,
      readHeapStats: () => ({ used: 100, limit: 1000 })
    });

    const p0 = gate.admit(() => new Promise((r) => {
      releaseFirst = () => { order.push('first'); r('first'); };
    }), { priority: 'background' });
    const pBg1 = gate.admit(async () => { order.push('bg1'); return 'bg1'; }, { priority: 'background' });
    const pBg2 = gate.admit(async () => { order.push('bg2'); return 'bg2'; }, { priority: 'background' });
    const pFg = gate.admit(async () => { order.push('fg'); return 'fg'; }, { priority: 'foreground' });
    // 此时队列已满 3 项，再来 foreground 将淘汰尾部 bg2
    const pFg2 = gate.admit(async () => { order.push('fg2'); return 'fg2'; }, { priority: 'foreground' });

    releaseFirst();
    const results = await Promise.all([p0, pBg1, pBg2, pFg, pFg2]);
    assert.equal(results[0], 'first');
    assert.equal(results[2], undefined, '满队列时新前台请求应淘汰低优先级后台排队任务');
    assert.ok(order.indexOf('fg') < order.indexOf('bg1'), '前台请求必须优先于排队后台请求执行');
    assert.ok(order.indexOf('fg2') < order.indexOf('bg1'));

    let checks = 0;
    const pressureGate = createColdReadGate({
      heapHighWaterRatio: 2 / 3,
      backoffMs: 10,
      maxBackoffRetries: 1,
      readHeapStats: () => {
        checks += 1;
        return checks === 1 ? { used: 800, limit: 1000 } : { used: 300, limit: 1000 };
      }
    });
    const recovered = await pressureGate.admit(async () => 'ok-after-backoff');
    assert.equal(recovered, 'ok-after-backoff');
    assert.equal(pressureGate.getStats().backoffCount, 1);

    const persistentHighGate = createColdReadGate({
      heapHighWaterRatio: 2 / 3,
      backoffMs: 5,
      maxBackoffRetries: 1,
      readHeapStats: () => ({ used: 900, limit: 1000 })
    });
    const droppedOnOomRisk = await persistentHighGate.admit(async () => 'should-not-run');
    assert.equal(droppedOnOomRisk, undefined);

    // 2. readImageDimensionsFromFile 校验 PNG/JPEG/符号链接/缺失文件
    const pngPath = join(env.workspaceRoot, 'sample.png');
    writeFileSync(pngPath, Buffer.concat([buildPngHeaderBuffer(1920, 1080), Buffer.alloc(128 * 1024, 0)]));
    assert.deepEqual(readImageDimensionsFromFile(pngPath), { width: 1920, height: 1080, format: 'png' });
    const badPath = join(env.workspaceRoot, 'not-img.bin');
    writeFileSync(badPath, Buffer.from([1, 2, 3, 4]));
    assert.equal(readImageDimensionsFromFile(badPath), null);
    assert.equal(readImageDimensionsFromFile(join(env.workspaceRoot, 'missing.png')), null);

    // 3. foldLargeTranscriptIfNeeded：低于阈值主线程 vs 超阈值 Worker 线程 vs Worker 异常回退主线程
    const trLines = [];
    for (let i = 0; i < 40; i++) {
      trLines.push({
        step_index: i,
        type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        content: `Worker fold test line ${i} ` + 'A'.repeat(120)
      });
    }
    env.upsertSummary({ conversationId: convId, title: 'Worker 折叠验证' });
    env.writeConvDb(convId, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 12000, outputTokens: 400, stepIndices: [1] }],
      steps: trLines.map((l) => ({ idx: l.step_index, stepType: l.type === 'USER_INPUT' ? 14 : 15, status: 3 }))
    });
    env.writeTranscript(convId, trLines);
    const transcriptPath = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

    const smallFold = await foldLargeTranscriptIfNeeded(transcriptPath, { thresholdBytes: 10 * 1024 * 1024 });
    assert.equal(smallFold.ok, true);
    assert.equal(smallFold.usedWorker, false);
    assert.equal(smallFold.lineCount, 40);

    const workerFold = await foldLargeTranscriptIfNeeded(transcriptPath, { thresholdBytes: 512 });
    assert.equal(workerFold.ok, true);
    assert.equal(workerFold.usedWorker, true);
    assert.equal(workerFold.lineCount, 40);
    assert.deepEqual(workerFold.entries, smallFold.entries);

    const fallbackFold = await foldLargeTranscriptIfNeeded(transcriptPath, {
      thresholdBytes: 512,
      workerFactory: () => {
        throw new Error('worker_disabled_mock');
      }
    });
    assert.equal(fallbackFold.ok, true);
    assert.equal(fallbackFold.usedWorker, false);
    assert.equal(fallbackFold.fallbackReason, 'worker_disabled_mock');
    assert.equal(fallbackFold.lineCount, 40);

    // 4. readSessionDetailAsync 端到端通过冷读门禁与 Worker 折叠超大转录本
    const asyncRes = await readSessionDetailAsync(convId, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      thresholdBytes: 512,
      gate
    });
    assert.equal(asyncRes.found, true);
    assert.equal(asyncRes.stats.stepsCount, 40);
  } finally {
    env.cleanup();
  }
});

test('session-detail R1 回归: Major-1 全接口预算收敛 / Major-4 门禁不穿透与全量缓存复用 / Major-7 乱序命令游标 / Minor-3&4', async () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 2, 15, 0, 0);

  try {
    // 1. [Major-1] 1200+ 步高密 step 粒度 timeline 在 32KB 紧缩预算下严格收敛且 stats 总量不变
    const denseConv = 'conv-r1-major1-dense';
    const denseSteps = [];
    const denseGens = [];
    const denseLines = [];
    const denseFiles = [];
    for (let i = 0; i < 1200; i++) {
      const ts = baseTs + i * 2000;
      denseSteps.push({ idx: i, stepType: 15, status: 3, timings: { createdMs: ts, completedMs: ts + 300 } });
      denseGens.push({
        idx: i,
        modelName: 'Gemini 4 Hydrogen (Low)',
        inputTokens: 1000 + i,
        cacheReadTokens: 500,
        outputTokens: 50,
        stepIndices: [i]
      });
      const fileTarget = join(env.workspaceRoot, 'src', `mod-${i % 150}.ts`);
      if (i < 150) denseFiles.push(fileTarget);
      denseLines.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        created_at: new Date(ts + 300).toISOString(),
        content: `Dense planner step ${i} ` + 'D'.repeat(220),
        tool_calls: [
          { name: 'edit_file', args: { Path: fileTarget, Target: 'a', Replacement: 'a\nb' } }
        ]
      });
    }
    env.upsertSummary({
      conversationId: denseConv,
      title: '1200步高密timeline测试',
      stepCount: 1200,
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb(denseConv, { generations: denseGens, steps: denseSteps });
    env.writeTranscript(denseConv, denseLines);

    const tightDetailBudget = 32 * 1024;
    const denseRes = readSessionDetail(denseConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      granularity: 'step',
      maxResponseBytes: tightDetailBudget
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(denseRes), 'utf8') <= tightDetailBudget,
      '1200步高密 timeline 响应必须严格 <= maxResponseBytes'
    );
    assert.equal(denseRes.pagination.payloadTrimmed, true);
    assert.equal(denseRes.stats.stepsCount, 1200);
    assert.equal(denseRes.stats.generationsCount, 1200);

    // 1.2 [Major-1] readSessionDelta 紧缩预算裁剪且保持净增量与分类差精确
    const deltaBaseline = readSessionDelta(denseConv, {
      seq: 1199,
      baseSeq: 600,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    });
    const tightDeltaBudget = 4096;
    const deltaTrimmed = readSessionDelta(denseConv, {
      seq: 1199,
      baseSeq: 600,
      maxResponseBytes: tightDeltaBudget,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    });
    assert.ok(Buffer.byteLength(JSON.stringify(deltaTrimmed), 'utf8') <= tightDeltaBudget);
    assert.equal(deltaTrimmed.approximate, true);
    assert.equal(deltaTrimmed.totalTokens, deltaBaseline.totalTokens);
    assert.equal(deltaTrimmed.baseTotalTokens, deltaBaseline.baseTotalTokens);
    assert.equal(deltaTrimmed.netDeltaTokens, deltaBaseline.netDeltaTokens);
    assert.deepEqual(deltaTrimmed.categoryDiffs, deltaBaseline.categoryDiffs);

    // 1.3 [Major-1] readSessionHistory('files' | 'commands') 紧缩预算分页无漏无重
    const cmdDenseConv = 'conv-r1-major1-hist';
    const cmdSteps = [];
    const cmdLines = [];
    const longOut = 'OUT_HISTORY_'.repeat(160);
    for (let i = 0; i < 60; i++) {
      const pIdx = i * 2;
      const gIdx = i * 2 + 1;
      cmdSteps.push({ idx: pIdx, stepType: 15, status: 3, timings: { createdMs: baseTs + pIdx * 1000, completedMs: baseTs + pIdx * 1000 + 100 } });
      cmdSteps.push({ idx: gIdx, stepType: 132, status: 3, timings: { createdMs: baseTs + gIdx * 1000, completedMs: baseTs + gIdx * 1000 + 200 } });
      cmdLines.push({
        step_index: pIdx,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        content: `Run cmd ${i}`,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: `echo cmd-${i}`, Cwd: env.workspaceRoot } },
          { name: 'edit_file', args: { Path: join(env.workspaceRoot, 'src', `f-${i % 12}.ts`), Target: 'x', Replacement: 'x\ny' } }
        ]
      });
      cmdLines.push({
        step_index: gIdx,
        type: 'GENERIC',
        status: 'DONE',
        content: `Command exited with code 0.\n${longOut}`
      });
    }
    env.upsertSummary({
      conversationId: cmdDenseConv,
      title: 'history分页预算测试',
      stepCount: 120,
      workspaceUris: [toFileUri(env.workspaceRoot)]
    });
    env.writeConvDb(cmdDenseConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 1000, outputTokens: 100, stepIndices: [0] }],
      steps: cmdSteps
    });
    env.writeTranscript(cmdDenseConv, cmdLines);

    for (const part of ['files', 'commands']) {
      const budget = 4096;
      const seenKeys = [];
      let cursor = null;
      let guard = 0;
      while (guard++ < 100) {
        const page = readSessionHistory(cmdDenseConv, {
          part,
          beforeStepIndex: cursor,
          limit: 100,
          maxResponseBytes: budget,
          dataDir: env.dataDir,
          appDataDir: env.appDataDir
        });
        assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= budget, `${part} 页体积必须 <= ${budget}`);
        assert.ok(page.items.length > 0, `${part} 单页不得返回空集`);
        for (const item of page.items) {
          seenKeys.push(part === 'files' ? item.displayPath : `${item.stepIndex}:${item.command}`);
        }
        if (!page.hasMore) break;
        assert.notEqual(page.nextBeforeStepIndex, null);
        cursor = page.nextBeforeStepIndex;
      }
      const expectedTotal = part === 'files' ? 12 : 60;
      assert.equal(seenKeys.length, expectedTotal, `${part} 分页拼接总条目必须精确等于 ${expectedTotal}`);
      assert.equal(new Set(seenKeys).size, expectedTotal, `${part} 分页不得存在重复项`);
    }

    // 2. [Major-7] 乱序 tool_call_id 配对且命令总数 > maxCommands 时，readSessionDetail 与 readSessionHistory('commands') 拼接零漏零重
    const oooConv = 'conv-r1-major7-ooo';
    const oooSteps = [];
    const oooLines = [];
    let nextIdx = 0;
    const expectedCmdIds = [];
    for (let batch = 0; batch < 4; batch++) {
      const plannerIdx = nextIdx++;
      oooSteps.push({ idx: plannerIdx, stepType: 15, status: 3, timings: { createdMs: baseTs + plannerIdx * 1000, completedMs: baseTs + plannerIdx * 1000 + 100 } });
      const calls = [];
      for (let k = 0; k < 3; k++) {
        const cid = `ooo-${batch}-${k}`;
        calls.push({ id: cid, name: 'run_command', args: { CommandLine: `echo ${cid}`, Cwd: env.workspaceRoot } });
      }
      oooLines.push({
        step_index: plannerIdx,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        content: `batch ${batch}`,
        tool_calls: calls
      });
      // 倒序返回 GENERIC（k=2,1,0）
      for (let k = 2; k >= 0; k--) {
        const genIdx = nextIdx++;
        const cid = `ooo-${batch}-${k}`;
        expectedCmdIds.push(`${genIdx}:echo ${cid}`);
        oooSteps.push({ idx: genIdx, stepType: 132, status: 3, timings: { createdMs: baseTs + genIdx * 1000, completedMs: baseTs + genIdx * 1000 + 50 } });
        oooLines.push({
          step_index: genIdx,
          type: 'GENERIC',
          status: 'DONE',
          tool_call_id: cid,
          content: `Command exited with code 0.\nok-${cid}`
        });
      }
    }
    env.upsertSummary({ conversationId: oooConv, title: '乱序命令排序与游标边界', stepCount: nextIdx });
    env.writeConvDb(oooConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 1000, outputTokens: 100, stepIndices: [0] }],
      steps: oooSteps
    });
    env.writeTranscript(oooConv, oooLines);

    const oooDetail = readSessionDetail(oooConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      maxCommands: 5
    });
    const detailExecs = oooDetail.commandActivity.executions;
    for (let i = 1; i < detailExecs.length; i++) {
      assert.ok(detailExecs[i].stepIndex >= detailExecs[i - 1].stepIndex, 'executions 必须按 stepIndex 升序排列');
    }
    const oooHistory = readSessionHistory(oooConv, {
      part: 'commands',
      beforeStepIndex: detailExecs[0].stepIndex,
      limit: 100,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    });
    const stitched = [...oooHistory.items, ...detailExecs].map((c) => `${c.stepIndex}:${c.command}`);
    assert.deepEqual(stitched, expectedCmdIds);

    // 3. [Major-4] 持续高水位门禁不穿透主线程读取 transcript 且不污染缓存，水位恢复后立刻完整返回；命中全量缓存直接投影
    const gatedConv = 'conv-r1-major4-gated';
    env.upsertSummary({ conversationId: gatedConv, title: '冷读高水位门禁测试', stepCount: 2 });
    env.writeConvDb(gatedConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 5000, outputTokens: 120, stepIndices: [1] }],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 50 } },
        { idx: 1, stepType: 15, status: 3, timings: { createdMs: baseTs + 100, completedMs: baseTs + 300 } }
      ]
    });
    env.writeTranscript(gatedConv, [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'ONLY_IN_TRANSCRIPT_PROMPT' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        content: 'ONLY_IN_TRANSCRIPT_REPLY',
        tool_calls: [{ name: 'read_file', args: { Path: join(env.workspaceRoot, 'src', 'gated.ts') } }]
      }
    ]);

    const highGate = createColdReadGate({
      heapHighWaterRatio: 2 / 3,
      backoffMs: 5,
      maxBackoffRetries: 1,
      readHeapStats: () => ({ used: 900, limit: 1000 })
    });
    const gatedRes = await readSessionDetailAsync(gatedConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      gate: highGate
    });
    assert.equal(gatedRes.found, true);
    assert.equal(gatedRes.fileActivity.length, 0, '门禁触发时严禁穿透主线程偷读 transcript');

    const recoveredGate = createColdReadGate({
      heapHighWaterRatio: 2 / 3,
      backoffMs: 5,
      maxBackoffRetries: 1,
      readHeapStats: () => ({ used: 200, limit: 1000 })
    });
    const unGatedRes = await readSessionDetailAsync(gatedConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      gate: recoveredGate
    });
    assert.equal(unGatedRes.fileActivity.length, 1, '水位恢复后二次调用不得命中脏缓存，必须读出完整 transcript');

    // 验证已有 FULL_SESSION_LRU_CACHE 时，readSessionDetailAsync 直接复用全量缓存投影新窗口（如 maxSteps: 1）
    const windowFromFull = await readSessionDetailAsync(gatedConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      maxSteps: 1,
      gate: highGate
    });
    assert.equal(windowFromFull.steps.length, 1);
    assert.equal(windowFromFull.fileActivity.length, 1);

    // 4. [Major-5] >260KB JSON 字符串工具参数折叠保文件行数 + 跨块超限行跳过 + terminate() 调用验证
    const bigArgConv = 'conv-r1-major5-bigargs';
    const bigWriteLines = Array.from({ length: 1150 }, (_, i) => `export const w_${i} = "${'W'.repeat(230)}";`).join('\n');
    const bigCreateLines = Array.from({ length: 1120 }, (_, i) => `export const c_${i} = "${'C'.repeat(235)}";`).join('\n');
    const writeFileJsonArgs = JSON.stringify({ Path: join(env.workspaceRoot, 'src', 'big-write.ts'), Content: bigWriteLines });
    const fastEditsJsonArgs = JSON.stringify({
      edits: JSON.stringify([{ path: join(env.workspaceRoot, 'src', 'big-create.ts'), create: bigCreateLines }])
    });
    assert.ok(writeFileJsonArgs.length > 260_000);
    assert.ok(fastEditsJsonArgs.length > 260_000);

    env.upsertSummary({ conversationId: bigArgConv, title: '超大JSON参数折叠', stepCount: 1, workspaceUris: [toFileUri(env.workspaceRoot)] });
    env.writeConvDb(bigArgConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 2000, outputTokens: 200, stepIndices: [0] }],
      steps: [{ idx: 0, stepType: 15, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 200 } }]
    });
    env.writeTranscript(bigArgConv, [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        content: 'big file writes',
        tool_calls: [
          { name: 'write_file', args: writeFileJsonArgs },
          { name: 'fast_apply_edits', args: fastEditsJsonArgs }
        ]
      }
    ]);

    const syncBigRes = readSessionDetail(bigArgConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    const asyncBigRes = await readSessionDetailAsync(bigArgConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      thresholdBytes: 512,
      forceRefresh: true
    });
    for (const res of [syncBigRes, asyncBigRes]) {
      const fWrite = res.fileActivity.find((f) => f.name === 'big-write.ts');
      const fCreate = res.fileActivity.find((f) => f.name === 'big-create.ts');
      assert.ok(fWrite && fCreate);
      assert.equal(fWrite.linesAdded, 1150);
      assert.equal(fCreate.linesAdded, 1120);
    }

    // 4.2 跨 64KB 块且仅在含 \n 块才突破 maxLineBytes 的超限行，主线程与 Worker 双路径均须严格跳过
    const overLinePath = join(env.root, 'cross-chunk-overlimit.jsonl');
    const crossOverLine = JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'X'.repeat(72_000) });
    assert.ok(Buffer.byteLength(crossOverLine, 'utf8') > 70_000);
    writeFileSync(
      overLinePath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'head-ok' }),
        crossOverLine,
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'tail-ok' })
      ].join('\n') + '\n',
      'utf8'
    );
    const overMain = await foldLargeTranscriptIfNeeded(overLinePath, { maxLineBytes: 70_000, disableWorker: true });
    const overWorker = await foldLargeTranscriptIfNeeded(overLinePath, { maxLineBytes: 70_000, forceWorker: true });
    assert.deepEqual(overMain.entries.map((e) => e.stepIndex), [0, 2]);
    assert.deepEqual(overWorker.entries.map((e) => e.stepIndex), [0, 2]);

    // 4.3 workerFactory 发出 { ok: false, error: 'boom' } 时触发 terminate() 并正常回退主线程
    let terminateCalls = 0;
    const termRes = await foldLargeTranscriptIfNeeded(overLinePath, {
      maxLineBytes: 70_000,
      forceWorker: true,
      workerFactory: () => {
        const listeners = new Map();
        const mockWorker = {
          on(ev, fn) {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
          },
          terminate() {
            terminateCalls += 1;
          }
        };
        setTimeout(() => {
          for (const fn of listeners.get('message') || []) fn({ ok: false, error: 'boom' });
        }, 5);
        return mockWorker;
      }
    });
    assert.equal(terminateCalls, 1);
    assert.equal(termRes.ok, true);
    assert.equal(termRes.usedWorker, false);
    assert.equal(termRes.fallbackReason, 'boom');
    assert.deepEqual(termRes.entries.map((e) => e.stepIndex), [0, 2]);

    // 5. [Minor-3] 中文 UTF-8 3 字节字符精确跨越 64KB (65536 字节) chunk 边界（主线程 / Worker / async 三路径）
    const utf8Conv = 'conv-r1-minor3-utf8';
    const uLine0Base = JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '' });
    const uLine1Prefix = '{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"';
    const uPadLen = 65535 - Buffer.byteLength(`${uLine0Base}\n${uLine1Prefix}`, 'utf8');
    assert.ok(uPadLen > 0);
    const uLine0 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'A'.repeat(uPadLen) });
    const expectedStepText = '跨块中文步骤校验-BETA';
    assert.equal(Buffer.byteLength(`${uLine0}\n${uLine1Prefix}`, 'utf8'), 65535);
    env.upsertSummary({ conversationId: utf8Conv, title: 'UTF8边界步骤', stepCount: 2 });
    env.writeConvDb(utf8Conv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 100, outputTokens: 10, stepIndices: [0] }],
      steps: [
        { idx: 0, stepType: 14, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 50 } },
        { idx: 1, stepType: 14, status: 3, timings: { createdMs: baseTs + 100, completedMs: baseTs + 150 } }
      ]
    });
    env.writeTranscript(utf8Conv, [uLine0, `${uLine1Prefix}${expectedStepText}"}`]);
    const utf8TranscriptPath = join(env.appDataDir, 'brain', utf8Conv, '.system_generated', 'logs', 'transcript.jsonl');

    const utf8MainFold = await foldLargeTranscriptIfNeeded(utf8TranscriptPath, { disableWorker: true });
    const utf8WorkerFold = await foldLargeTranscriptIfNeeded(utf8TranscriptPath, { thresholdBytes: 1024 });
    assert.equal(utf8MainFold.entries[1].preview, expectedStepText);
    assert.equal(utf8WorkerFold.entries[1].preview, expectedStepText);
    assert.equal(utf8WorkerFold.entries[1].preview.includes('\uFFFD'), false);

    const utf8AsyncDetail = await readSessionDetailAsync(utf8Conv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      thresholdBytes: 1024
    });
    assert.equal(utf8AsyncDetail.steps[1].preview, expectedStepText);
    assert.equal(utf8AsyncDetail.steps[1].preview.includes('\uFFFD'), false);

    // 6. [Minor-4] >600 短工具段（间隔 5s、每段 50ms）触发合并后 activeDurationMs 不被合并缝隙膨胀
    const spanConv = 'conv-r1-minor4-spans';
    const spanSteps = [
      { idx: 0, stepType: 15, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 50 } }
    ];
    for (let i = 1; i <= 620; i++) {
      const start = baseTs + i * 5050;
      spanSteps.push({
        idx: i,
        stepType: 132,
        status: 3,
        timings: { createdMs: start, completedMs: start + 50 }
      });
    }
    env.upsertSummary({ conversationId: spanConv, title: '620短工具段activeSpan验证', stepCount: 621 });
    env.writeConvDb(spanConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 1000, outputTokens: 100, ttftMs: 20, streamingMs: 30, stepIndices: [0] }],
      steps: spanSteps
    });
    const spanDetail = readSessionDetail(spanConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(spanDetail.stats.activeDurationMs, 621 * 50);
  } finally {
    setRuntimePricingRates(null);
    env.cleanup();
  }
});

test('session-detail 终审回归: Major-4 events/commands分组边界零漏项 / Major-5 定价更新LRU失效 / Minor-1 terminate异步拒绝与on抛错兜底', async () => {
  const env = createSessionTestEnv();
  const baseTs = Date.UTC(2026, 11, 2, 16, 0, 0);

  try {
    // 1. [Major-4] 单步多事件（15步 * 6 skill_load = 90 条）与单步多命令（15步 * 7 run_command = 105 条）在窗口/紧缩预算下与 readSessionHistory 拼接零漏零重
    const multiEvConv = 'conv-final-major4-events';
    const evDbSteps = [];
    const evLines = [];
    const skillFiles = [];
    for (let s = 0; s < 6; s++) {
      const sDir = join(env.configRoot, 'skills', `sk-${s}`);
      mkdirSync(sDir, { recursive: true });
      const sp = join(sDir, 'SKILL.md');
      writeFileSync(sp, `---\nname: sk-${s}\ndescription: sk\n---\n`, 'utf8');
      skillFiles.push(sp);
    }
    for (let i = 0; i < 15; i++) {
      const ts = baseTs + i * 1000;
      evDbSteps.push({ idx: i, stepType: 15, status: 3, timings: { createdMs: ts, completedMs: ts + 100 } });
      evLines.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        created_at: new Date(ts + 100).toISOString(),
        content: `load skills step ${i}`,
        tool_calls: skillFiles.map((sp, sIdx) => ({
          id: `sk-${i}-${sIdx}`,
          name: 'read_file',
          args: { Path: sp }
        }))
      });
    }
    env.upsertSummary({ conversationId: multiEvConv, title: '单步多事件拼接验证', stepCount: 15 });
    env.writeConvDb(multiEvConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 1000, outputTokens: 100, stepIndices: [0] }],
      steps: evDbSteps
    });
    env.writeTranscript(multiEvConv, evLines);

    const evDetail = readSessionDetail(multiEvConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      maxEvents: 5
    });
    assert.equal(evDetail.pagination.eventsTotal, 90);
    assert.ok(evDetail.events.length >= 6);
    const evCollectedTail = evDetail.events.map((e) => e.id);
    const evOlder = [];
    let evCursor = evDetail.events.length > 0 ? evDetail.events[0].stepIndex : null;
    while (true) {
      const page = readSessionHistory(multiEvConv, {
        part: 'events',
        beforeStepIndex: evCursor,
        limit: 10,
        dataDir: env.dataDir,
        appDataDir: env.appDataDir
      });
      evOlder.unshift(...page.items.map((e) => e.id));
      if (!page.hasMore) break;
      evCursor = page.nextBeforeStepIndex;
    }
    const evStitched = [...evOlder, ...evCollectedTail];
    assert.equal(evStitched.length, 90);
    assert.equal(new Set(evStitched).size, 90);

    // 1.2 单步 7 命令（15步 = 105 条），在紧缩 maxResponseBytes 触发 Stage 1 cap=60/20 裁剪后，与 readSessionHistory('commands') 拼接严格等于全量 105 条
    const multiCmdConv = 'conv-final-major4-cmds';
    const cmdDbSteps = [];
    const cmdLines = [];
    let stepCursor = 0;
    const expectedCmdKeys = [];
    for (let batch = 0; batch < 15; batch++) {
      const pIdx = stepCursor++;
      cmdDbSteps.push({ idx: pIdx, stepType: 15, status: 3, timings: { createdMs: baseTs + pIdx * 500, completedMs: baseTs + pIdx * 500 + 50 } });
      const calls = [];
      for (let k = 0; k < 7; k++) {
        const cid = `mc-${batch}-${k}`;
        calls.push({ id: cid, name: 'run_command', args: { CommandLine: `echo ${cid}`, Cwd: env.workspaceRoot } });
      }
      cmdLines.push({
        step_index: pIdx,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'Gemini 4 Hydrogen (Low)',
        content: `batch ${batch}`,
        tool_calls: calls
      });
      for (let k = 0; k < 7; k++) {
        const gIdx = stepCursor++;
        const cid = `mc-${batch}-${k}`;
        expectedCmdKeys.push(`${gIdx}:echo ${cid}`);
        cmdDbSteps.push({ idx: gIdx, stepType: 132, status: 3, timings: { createdMs: baseTs + gIdx * 500, completedMs: baseTs + gIdx * 500 + 20 } });
        cmdLines.push({
          step_index: gIdx,
          type: 'GENERIC',
          status: 'DONE',
          tool_call_id: cid,
          content: `Command exited with code 0.\n${'C'.repeat(400)}`
        });
      }
    }
    env.upsertSummary({ conversationId: multiCmdConv, title: '单步7命令Stage1裁剪验证', stepCount: stepCursor });
    env.writeConvDb(multiCmdConv, {
      generations: [{ idx: 0, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 1000, outputTokens: 100, stepIndices: [0] }],
      steps: cmdDbSteps
    });
    env.writeTranscript(multiCmdConv, cmdLines);

    // 先测基线命令数，取一个触发 Stage 1 executions cap=60/20 的紧缩预算
    const baselineCmdDetail = readSessionDetail(multiCmdConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    const baseBytes = Buffer.byteLength(JSON.stringify(baselineCmdDetail), 'utf8');
    const stage1Budget = Math.max(12 * 1024, Math.floor(baseBytes * 0.45));
    const trimmedCmdDetail = readSessionDetail(multiCmdConv, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      maxResponseBytes: stage1Budget
    });
    assert.ok(Buffer.byteLength(JSON.stringify(trimmedCmdDetail), 'utf8') <= stage1Budget);
    assert.equal(trimmedCmdDetail.pagination.payloadTrimmed, true);
    assert.equal(trimmedCmdDetail.pagination.commandsTotal, 105);

    const cmdTail = trimmedCmdDetail.commandActivity.executions;
    assert.ok(cmdTail.length < 105);
    let cmdCursor = cmdTail.length > 0 ? cmdTail[0].stepIndex : null;
    const cmdOlder = [];
    while (true) {
      const page = readSessionHistory(multiCmdConv, {
        part: 'commands',
        beforeStepIndex: cmdCursor,
        limit: 30,
        dataDir: env.dataDir,
        appDataDir: env.appDataDir
      });
      cmdOlder.unshift(...page.items);
      if (!page.hasMore) break;
      cmdCursor = page.nextBeforeStepIndex;
    }
    const cmdStitched = [...cmdOlder, ...cmdTail].map((c) => `${c.stepIndex}:${c.command}`);
    assert.deepEqual(cmdStitched, expectedCmdKeys);

    // 2. [Major-5] setRuntimePricingRates 更新运行期定价后，readSessionDetail 与 readSessionDetailAsync 缓存立即失效
    setRuntimePricingRates(null);
    const priceCacheConv = 'conv-final-major5-pricing';
    env.upsertSummary({ conversationId: priceCacheConv, title: '运行期定价LRU失效验证', stepCount: 1 });
    env.writeConvDb(priceCacheConv, {
      generations: [
        { idx: 0, modelName: 'r1-session-dynamic-model', inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0, stepIndices: [0] }
      ],
      steps: [{ idx: 0, stepType: 15, status: 3, timings: { createdMs: baseTs, completedMs: baseTs + 100 } }]
    });

    const syncBefore = readSessionDetail(priceCacheConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    const asyncBefore = await readSessionDetailAsync(priceCacheConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(syncBefore.stats.unpricedCalls, 1);
    assert.equal(syncBefore.stats.estimatedCostUsd, 0);
    assert.equal(asyncBefore.stats.unpricedCalls, 1);
    assert.equal(asyncBefore.stats.estimatedCostUsd, 0);

    setRuntimePricingRates(parseModelsDevCatalog({
      openai: {
        models: {
          'r1-session-dynamic-model': { cost: { input: 3.5, cache_read: 0.35, output: 14.0 } }
        }
      }
    }, '2026-12-02'));

    const syncAfter = readSessionDetail(priceCacheConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    const asyncAfter = await readSessionDetailAsync(priceCacheConv, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(syncAfter.stats.unpricedCalls, 0);
    assert.equal(syncAfter.stats.estimatedCostUsd, 3.5);
    assert.equal(asyncAfter.stats.unpricedCalls, 0);
    assert.equal(asyncAfter.stats.estimatedCostUsd, 3.5);

    // 3. [Minor-1] runFoldInWorker 对 terminate() 返回 rejected Promise 以及 worker.on() 同步抛错零未捕获拒绝、零泄漏并回退主线程
    const fallbackFile = join(env.root, 'minor1-worker-err.jsonl');
    writeFileSync(fallbackFile, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'minor1 ok' }) + '\n', 'utf8');

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let termRejectedCalls = 0;
      const resTermRej = await foldLargeTranscriptIfNeeded(fallbackFile, {
        forceWorker: true,
        workerFactory: () => {
          const listeners = new Map();
          const mockWorker = {
            on(ev, fn) {
              if (!listeners.has(ev)) listeners.set(ev, []);
              listeners.get(ev).push(fn);
            },
            terminate() {
              termRejectedCalls += 1;
              return Promise.reject(new Error('terminate_async_rejected'));
            }
          };
          setTimeout(() => {
            for (const fn of listeners.get('message') || []) fn({ ok: false, error: 'boom_rej' });
          }, 5);
          return mockWorker;
        }
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(termRejectedCalls, 1);
      assert.equal(resTermRej.ok, true);
      assert.equal(resTermRej.entries[0].preview, 'minor1 ok');

      let termOnThrowCalls = 0;
      const resOnThrow = await foldLargeTranscriptIfNeeded(fallbackFile, {
        forceWorker: true,
        timeoutMs: 10_000,
        workerFactory: () => ({
          on() {
            throw new Error('on_listener_failed');
          },
          terminate() {
            termOnThrowCalls += 1;
          }
        })
      });
      assert.equal(termOnThrowCalls, 1);
      assert.equal(resOnThrow.ok, true);
      assert.equal(resOnThrow.fallbackReason, 'on_listener_failed');
      assert.equal(resOnThrow.entries[0].preview, 'minor1 ok');
      assert.equal(unhandled.length, 0, '不得产生任何 unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    setRuntimePricingRates(null);
    env.cleanup();
  }
});
