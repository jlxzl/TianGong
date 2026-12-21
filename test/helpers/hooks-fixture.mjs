import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './protobuf-fixture.mjs';

export function createFixtureEnv(prefix = 'tg-hooks-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'plugin_data', 'tiangong'), { recursive: true });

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
    dataDir,
    appDataDir,
    quotaSamplesPath: join(dataDir, 'quota-samples.json'),
    addChild(childId, agentName, parentId, killed = 0, status = 'CASCADE_RUN_STATUS_IDLE', lastModified = '2026-11-27 12:00:00') {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
        childId, agentName, parentId, killed, status, lastModified
      );
      db.close();
    },
    setConvGen(convId, { modelName, ctxTokens, lastRequestMs }) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        1,
        buildGenMetadataBlob({ modelName, inputTokens: 10000, cacheReadTokens: Math.max(0, ctxTokens - 10000), stepIndex: 5 })
      );
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(5, buildStepMetadataBlob(lastRequestMs));
      db.close();
    },
    setConvHistory(convId, items) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      for (const item of items) {
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
          item.idx,
          buildGenMetadataBlob({
            modelName: item.modelName,
            inputTokens: item.inputTokens ?? 10000,
            cacheReadTokens: item.cacheReadTokens ?? Math.max(0, (item.ctxTokens || 0) - 10000),
            stepIndex: item.stepIndex
          })
        );
        if (item.stepIndex !== undefined && item.requestMs !== undefined) {
          db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?)').run(
            item.stepIndex,
            buildStepMetadataBlob(item.requestMs)
          );
        }
      }
      db.close();
    },
    setQuota({ fiveHourPct = null, fiveHourAgeMin = 1, fiveHourReset = 1800000000000, weeklyPct = null, weeklyAgeMin = 1, weeklyReset = 1800500000000, now }) {
      const items = [];
      if (fiveHourPct !== null) {
        items.push({
          id: 'test::gemini-5h',
          active: true,
          lastAt: now - fiveHourAgeMin * 60000,
          resetTimeMs: fiveHourReset,
          checkpoints: [{ atMs: now - fiveHourAgeMin * 60000, fraction: fiveHourPct / 100 }]
        });
      }
      if (weeklyPct !== null) {
        items.push({
          id: 'test::gemini-weekly',
          active: true,
          lastAt: now - weeklyAgeMin * 60000,
          resetTimeMs: weeklyReset,
          checkpoints: [{ atMs: now - weeklyAgeMin * 60000, fraction: weeklyPct / 100 }]
        });
      }
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify(items), 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}
