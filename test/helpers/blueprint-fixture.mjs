import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './protobuf-fixture.mjs';

export function createBlueprintFixtureEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-bp-'));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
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

  return {
    root,
    workspaceRoot,
    dataDir,
    appDataDir,
    quotaSamplesPath: join(dataDir, 'quota-samples.json'),
    addConv(convId, agentName = '', parentId = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE') {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time) VALUES (?, ?, ?, ?, ?, ?)').run(
        convId, agentName, parentId, killed, status, '2026-12-09 12:00:00'
      );
      db.close();
    },
    setConvGen(convId, { modelName = 'gemini-4-neon-xhigh', ctxTokens = 100_000, lastRequestMs = Date.now() }) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
      db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      const genBlob = buildGenMetadataBlob({
        modelName,
        inputTokens: Math.min(10000, ctxTokens),
        cacheReadTokens: Math.max(0, ctxTokens - 10000),
        stepIndex: 1
      });
      const stepBlob = buildStepMetadataBlob(lastRequestMs);
      db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (1, ?)').run(genBlob);
      db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (1, ?)').run(stepBlob);
      db.close();
    },
    setQuota({ fiveHourPct = 80, weeklyPct = 80, now = Date.now() }) {
      const items = [];
      if (fiveHourPct !== null) {
        items.push({
          id: 'test::gemini-5h',
          active: true,
          lastAt: now - 60_000,
          resetTimeMs: now + 3600_000,
          checkpoints: [{ atMs: now - 60_000, fraction: fiveHourPct / 100 }]
        });
      }
      if (weeklyPct !== null) {
        items.push({
          id: 'test::gemini-weekly',
          active: true,
          lastAt: now - 60_000,
          resetTimeMs: now + 86400_000,
          checkpoints: [{ atMs: now - 60_000, fraction: weeklyPct / 100 }]
        });
      }
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify(items), 'utf8');
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

export function makeSampleEngineeringBlueprint(overrides = {}) {
  return {
    kind: 'engineering',
    projectTitle: '蓝图闭环测试',
    goal: '完成模块 A/B 改造并通过真机实测',
    nonGoals: ['不重构历史迁移脚本'],
    charterFiles: ['docs/spec.md'],
    workspaceMode: 'inherit',
    envCheck: {
      checked: true,
      available: ['node 22', 'npm test'],
      gaps: []
    },
    phases: [
      {
        id: 'P1',
        title: '核心引擎落地',
        stages: {
          freeze: {
            sharedFiles: ['src/shared/types.mjs'],
            contracts: ['冻结 FooContract 接口']
          },
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  {
                    id: 'S1',
                    title: '实现模块 A',
                    owner: 'worker-a',
                    tier: 'L2',
                    writeScopes: ['src/mod-a/'],
                    verifyCmd: 'node --test test/mod-a.test.mjs'
                  },
                  {
                    id: 'S2',
                    title: '实现模块 B',
                    owner: 'worker-b',
                    tier: 'L2',
                    writeScopes: ['src/mod-b/index.mjs'],
                    verifyCmd: 'node --test test/mod-b.test.mjs'
                  }
                ]
              }
            ]
          },
          review: {
            strategy: 'single',
            invariants: ['不得引入循环依赖', '零静默吞异常']
          },
          verify: {
            mode: 'live',
            entryPoints: ['dist/cli.mjs'],
            scenarios: ['真实运行 CLI 并核对落盘文件']
          },
          land: {
            regressionCmd: 'npm test',
            commitStrategy: 'P1 全绿后单 commit'
          }
        }
      }
    ],
    ...overrides
  };
}
