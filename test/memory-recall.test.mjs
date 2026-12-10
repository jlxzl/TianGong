import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import { EVOLUTION_SCHEMA_VERSION, MAX_MEMORY_INDEX_BYTES } from '../src/core/evolution-contract.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { getStateKey } from '../src/core/state.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { enableSilentMode } from '../src/modules/quota-guard/helpers.mjs';
import {
  clearMemoryIndexHookCache,
  evaluateMemoryRecall,
  getMemoryIndexPathForHook,
  readMemoryIndexForHook
} from '../src/modules/quota-guard/memory-recall.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function createRecallFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tg-memory-recall-'));
  tempDirs.push(root);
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
      source TEXT NOT NULL DEFAULT '',
      last_modified_time TEXT NOT NULL DEFAULT ''
    );
  `);
  sumDb.close();

  const wsHash = workspaceHash(workspaceRoot);

  return {
    root,
    workspaceRoot,
    wsHash,
    dataDir,
    appDataDir,
    writeMemoryIndex(entries, { targetWsHash = wsHash, schemaVersion = EVOLUTION_SCHEMA_VERSION, rawBuffer = null } = {}) {
      const indexPath = getMemoryIndexPathForHook(targetWsHash, { dataDir });
      mkdirSync(dirname(indexPath), { recursive: true });
      if (rawBuffer !== null) {
        writeFileSync(indexPath, rawBuffer);
        return indexPath;
      }
      const payload = {
        schemaVersion,
        generatedMs: Date.now(),
        workspaceHash: targetWsHash,
        entries
      };
      writeFileSync(indexPath, JSON.stringify(payload), 'utf8');
      return indexPath;
    },
    writeTranscript(convId, entries) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, 'transcript.jsonl');
      writeFileSync(
        filePath,
        entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n',
        'utf8'
      );
      return filePath;
    },
    addChildConversation(convId, parentId) {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, 0, ?, ?, ?)').run(
        convId,
        'sub-worker',
        parentId,
        'CASCADE_RUN_STATUS_RUNNING',
        'subagent',
        '2026-12-10 12:00:00'
      );
      db.close();
    },
    readPendingSignals() {
      const filePath = getPendingSignalsPath(dataDir);
      if (!existsSync(filePath)) return [];
      return readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    }
  };
}

test.after(() => {
  clearMemoryIndexHookCache();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('静态红线: memory-recall.mjs 不含 node:sqlite、evolution-store、settings.mjs、BOM 与 emoji', () => {
  for (const rel of ['src/modules/quota-guard/memory-recall.mjs', 'src/modules/quota-guard/pre-invocation.mjs']) {
    const raw = readFileSync(join(REPO_ROOT, rel));
    assert.equal(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, `${rel} 不得带 BOM`);
    const text = raw.toString('utf8');
    assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${rel} 不得含 emoji`);
    assert.equal(/node:sqlite|DatabaseSync|evolution-store/i.test(text), false, `${rel} 严禁引用数据库或演进存储模块`);
  }
  const recallSrc = readFileSync(join(REPO_ROOT, 'src/modules/quota-guard/memory-recall.mjs'), 'utf8');
  assert.equal(/settings\.mjs/i.test(recallSrc), false, 'memory-recall.mjs 不得直接依赖 settings.mjs');
});

test('readMemoryIndexForHook: mtimeNs:size:ino 缓存、热更新失效与 BOM/超限/坏 JSON Fail-Open', () => {
  const env = createRecallFixture();
  clearMemoryIndexHookCache();

  // 1. 缺失文件返回 null
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);

  // 2. 正常读取与缓存命中（返回的副本不可污染缓存）
  const indexPath = env.writeMemoryIndex([
    {
      id: 1,
      scope: 'project_private',
      title: '构建顺序',
      guidance: '先跑 esbuild 构建再跑单测',
      pathGlobs: ['scripts/build.mjs'],
      errorHashes: [],
      keywords: ['esbuild', 'build'],
      lastHitMs: 1000
    }
  ]);
  const first = readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir });
  assert.equal(first?.entries.length, 1);
  assert.equal(first.entries[0].title, '构建顺序');
  first.entries[0].title = '已篡改';

  const second = readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir });
  assert.equal(second?.entries[0].title, '构建顺序', '缓存副本不得被外部修改污染');

  // 3. 修改文件内容与时间戳后必须穿透缓存重新加载
  env.writeMemoryIndex([
    {
      id: 2,
      scope: 'global',
      title: '新条目',
      guidance: '使用原子写入',
      pathGlobs: ['src/core/*.mjs'],
      errorHashes: [],
      keywords: ['atomic', 'write'],
      lastHitMs: 2000
    }
  ]);
  const nextTime = new Date(Date.now() + 5000);
  utimesSync(indexPath, nextTime, nextTime);
  const reloaded = readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir });
  assert.equal(reloaded?.entries.length, 1);
  assert.equal(reloaded.entries[0].id, 2);

  // 4. UTF-8 BOM 严格拒绝
  const bomPayload = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(JSON.stringify({ schemaVersion: 1, entries: [{ id: 1, title: 'x', guidance: 'y' }] }), 'utf8')
  ]);
  env.writeMemoryIndex([], { rawBuffer: bomPayload });
  utimesSync(indexPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);

  // 5. 损坏 JSON 与错误 schemaVersion 严格拒绝
  env.writeMemoryIndex([], { rawBuffer: Buffer.from('{bad-json', 'utf8') });
  utimesSync(indexPath, new Date(Date.now() + 15_000), new Date(Date.now() + 15_000));
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);

  env.writeMemoryIndex([{ id: 1, title: 'old', guidance: 'v0' }], { schemaVersion: 99 });
  utimesSync(indexPath, new Date(Date.now() + 20_000), new Date(Date.now() + 20_000));
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);

  // 6. 空文件与超限文件（> MAX_MEMORY_INDEX_BYTES * 2）严格拒绝
  env.writeMemoryIndex([], { rawBuffer: Buffer.alloc(0) });
  utimesSync(indexPath, new Date(Date.now() + 23_000), new Date(Date.now() + 23_000));
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);

  env.writeMemoryIndex([], { rawBuffer: Buffer.alloc(MAX_MEMORY_INDEX_BYTES * 2 + 64, 0x20) });
  utimesSync(indexPath, new Date(Date.now() + 25_000), new Date(Date.now() + 25_000));
  assert.equal(readMemoryIndexForHook(env.wsHash, { dataDir: env.dataDir }), null);
});

test('三类触发优先级排序: 报错(100) > 细路径(60..80) > 粗路径，及同分 lastHitMs 排序与信号落盘', () => {
  const env = createRecallFixture();
  const now = 1_799_000_000_000;
  const errLine = 'Error: SQLITE_BUSY database is locked in src/core/db.mjs:42:7';
  const errHash = computeErrorFingerprint(errLine);

  env.writeMemoryIndex([
    {
      id: 101,
      scope: 'project_private',
      title: '粗路径通配规则',
      guidance: '修改 src 下文件需注意 ESM 后缀 .mjs',
      pathGlobs: ['src/**'],
      errorHashes: [],
      keywords: [],
      lastHitMs: 9000
    },
    {
      id: 102,
      scope: 'project_private',
      title: '细路径精确规则',
      guidance: '编辑 quota-guard 必须保持零 SQLite 依赖',
      pathGlobs: ['src/modules/quota-guard/*.mjs'],
      errorHashes: [],
      keywords: [],
      lastHitMs: 1000
    },
    {
      id: 103,
      scope: 'project_private',
      title: '数据库锁报错修复',
      guidance: '遇 SQLITE_BUSY 时退出长事务并改用短锁重试',
      pathGlobs: [],
      errorHashes: [errHash],
      keywords: [],
      lastHitMs: 500
    },
    {
      id: 104,
      scope: 'project_private',
      title: '关键词首轮项不应在工具循环触发',
      guidance: '仅首轮触发',
      pathGlobs: [],
      errorHashes: [],
      keywords: ['sqlite', 'database', 'locked'],
      lastHitMs: 99999
    }
  ]);

  // 构造跨轮 transcript：上一轮有无关报错不应误命中；当前轮有工具调用 + 新报错
  const oldErr = 'Error: OLD_TURN_ERROR should be ignored';
  const targetAbs = join(env.workspaceRoot, 'src', 'modules', 'quota-guard', 'demo.mjs');
  env.writeTranscript('conv-rank', [
    { type: 'USER_INPUT', step_index: 1, content: '上一轮问题' },
    { type: 'GENERIC', step_index: 2, content: oldErr },
    { type: 'USER_INPUT', step_index: 3, content: '这一轮继续排查' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 4,
      tool_calls: [
        { name: 'edit_file', args: { Path: targetAbs } }
      ]
    },
    {
      type: 'GENERIC',
      step_index: 5,
      content: `Completed At: 2026-12-10T10:00:00Z\nCommand exited with code 1\n${errLine}`
    }
  ]);

  const res = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-rank',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    lastUserInput: '这一轮继续排查'
  }, { ...env, now });

  assert.equal(res.injectSteps?.length, 1);
  assert.equal('metadata' in res.injectSteps[0].systemMessage, false, '严禁携带 metadata');
  const msg = res.injectSteps[0].systemMessage.systemMessage;
  const lines = msg.split('\n\n');
  assert.equal(lines.length, 2, '默认 memoryRecallMaxPerTurn=2');
  assert.match(lines[0], /^【项目记忆】数据库锁报错修复：/);
  assert.match(lines[1], /^【项目记忆】细路径精确规则：/);
  assert.equal(msg.includes('粗路径通配规则'), false, '细路径分数高于粗路径，粗路径排第 3 被截断');
  assert.equal(msg.includes('关键词首轮项'), false);

  // 验证 pending-signals.jsonl 追加 memory_hit 与 inject
  const signals = env.readPendingSignals();
  const hitSig = signals.find((s) => s.signalType === 'memory_hit');
  const injectSig = signals.find((s) => s.signalType === 'inject' && s.target === 'memory_recall');
  assert.ok(hitSig, '必须追加 memory_hit 信号');
  assert.equal(hitSig.conversationId, 'conv-rank');
  assert.equal(hitSig.workspaceHash, env.wsHash);
  assert.equal(hitSig.target, 'memory_recall');
  assert.equal(hitSig.fingerprint, '103,102');
  assert.deepEqual(hitSig.payload.ids, [103, 102]);
  assert.equal(hitSig.payload.scores[0], 100);
  assert.ok(hitSig.payload.scores[1] > 60 && hitSig.payload.scores[1] <= 80);
  assert.ok(injectSig, '必须追加 inject 信号');
  assert.equal(injectSig.payload.channel, 'memory_recall');

  // 再次同会话触发：103 与 102 已去重，剩下符合条件的 101（路径通配）在同轮继续被补招并追加合并到 state
  const res2 = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-rank',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 2,
    lastUserInput: '这一轮继续排查'
  }, { ...env, now: now + 1000 });
  assert.equal(res2.injectSteps?.length, 1);
  assert.match(res2.injectSteps[0].systemMessage.systemMessage, /^【项目记忆】粗路径通配规则：/);

  const stateRec = getStateKey('conv-rank::memoryRecall', { dataDir: env.dataDir, now: now + 1000 });
  assert.deepEqual(stateRec?.ids, [103, 102, 101]);

  // 第 3 次同会话无新匹配记忆，彻底静默
  const res3 = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-rank',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 3,
    lastUserInput: '这一轮继续排查'
  }, { ...env, now: now + 2000 });
  assert.deepEqual(res3, {});
});

test('首轮关键词触发: >=2 命中入选、大小写不敏感、<2 命中不触发、同分按 lastHitMs 降序', () => {
  const env = createRecallFixture();
  const now = 1_799_010_000_000;

  env.writeMemoryIndex([
    {
      id: 201,
      scope: 'project_private',
      title: 'OPC UA 断线重连',
      guidance: '重连前释放旧 Session 与 Subscription',
      pathGlobs: [],
      errorHashes: [],
      keywords: ['OPCUA', 'Session', 'Reconnect'],
      lastHitMs: 1000
    },
    {
      id: 202,
      scope: 'project_private',
      title: 'WCS 巷道锁策略',
      guidance: '双车同巷道先抢占入口节点锁',
      pathGlobs: [],
      errorHashes: [],
      keywords: ['WCS', 'Aisle', 'Deadlock'],
      lastHitMs: 8000
    },
    {
      id: 203,
      scope: 'project_private',
      title: '高频旧经验',
      guidance: '保持 opcua 心跳超时 5 秒',
      pathGlobs: [],
      errorHashes: [],
      keywords: ['opcua', 'session', 'heartbeat'],
      lastHitMs: 9000
    }
  ]);

  // 仅命中 1 个关键词不触发
  const missRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-kw-miss',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '帮我查一下 opcua 配置'
  }, { ...env, now });
  assert.deepEqual(missRes, {});

  // 命中 2 个以上关键词（大小写混合），且 201 与 203 均为 2 命中（20 分），203 因 lastHitMs 更高排第 1
  const hitRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-kw-hit',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '排查 opcua session 断流问题'
  }, { ...env, now });
  assert.equal(hitRes.injectSteps?.length, 1);
  const lines = hitRes.injectSteps[0].systemMessage.systemMessage.split('\n\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^【项目记忆】高频旧经验：/);
  assert.match(lines[1], /^【项目记忆】OPC UA 断线重连：/);
});

test('门控与豁免: #skip-memory、子会话、开关关闭豁免，静默模式仍正常召回，与 UI Craft 合并追加在末尾', () => {
  const env = createRecallFixture();
  const now = 1_799_020_000_000;

  env.writeMemoryIndex([
    {
      id: 301,
      scope: 'project_private',
      title: 'UI 面板禁区',
      guidance: '严禁使用 innerHTML 拼装 DOM',
      pathGlobs: ['src/ui/*.tsx'],
      errorHashes: [],
      keywords: ['panel', 'modal', 'dom'],
      lastHitMs: 5000
    },
    {
      id: 302,
      scope: 'project_private',
      title: 'OPC UA 节点缓存',
      guidance: '启动时批量 Browse 节点表后再订阅',
      pathGlobs: [],
      errorHashes: [],
      keywords: ['opcua', 'browse', 'subscription'],
      lastHitMs: 6000
    }
  ]);

  // 1. #skip-memory 豁免（通道 F 跳过；反引号引用 #skip-memory 不豁免）
  assert.deepEqual(dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-skip',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '排查 opcua browse subscription 流程 #skip-memory'
  }, { ...env, now }), {});

  const quotedRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-quoted',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '顺便问下 `#skip-memory` 怎么用，先排查 opcua browse subscription'
  }, { ...env, now });
  assert.equal(quotedRes.injectSteps?.length, 1);
  assert.match(quotedRes.injectSteps[0].systemMessage.systemMessage, /【项目记忆】OPC UA 节点缓存/);

  // 2. 子会话豁免
  env.addChildConversation('conv-child', 'conv-parent');
  assert.deepEqual(dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-child',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '排查 opcua browse subscription'
  }, { ...env, now }), {});

  // 3. 开关关闭豁免
  saveSettings({ modules: { quotaGuard: { evolution: { memoryRecallEnabled: false } } } }, { dataDir: env.dataDir });
  assert.deepEqual(dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-disabled',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '排查 opcua browse subscription'
  }, { ...env, now }), {});

  // 4. 低配额收尾分支（inQuotaWindDown）不触发通道 F
  saveSettings({ modules: { quotaGuard: { evolution: { memoryRecallEnabled: true } } } }, { dataDir: env.dataDir });
  writeFileSync(join(env.dataDir, 'quota-samples.json'), JSON.stringify([
    {
      id: 'test::gemini-5h',
      active: true,
      lastAt: now - 60_000,
      resetTimeMs: now + 3_600_000,
      checkpoints: [{ atMs: now - 60_000, fraction: 0.01 }]
    },
    {
      id: 'test::gemini-weekly',
      active: true,
      lastAt: now - 60_000,
      resetTimeMs: now + 86_400_000,
      checkpoints: [{ atMs: now - 60_000, fraction: 0.5 }]
    }
  ]), 'utf8');
  const lowQuotaRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-low-quota',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '排查 opcua browse subscription'
  }, { ...env, now });
  assert.equal(lowQuotaRes.injectSteps?.length, 1);
  assert.equal(lowQuotaRes.injectSteps[0].systemMessage.systemMessage.includes('【项目记忆】'), false);
  rmSync(join(env.dataDir, 'quota-samples.json'), { force: true });

  // 5. 常规态与 UI Craft 并存时追加在末尾；静默模式仍正常召回且 UI Craft 被静默跳过
  const bothRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-order',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '帮我重构前端页面 panel modal 的 dom 交互'
  }, { ...env, now });
  assert.equal(bothRes.injectSteps?.length, 2, '应合并 UI Craft 与通道 F 记忆召回');
  assert.match(bothRes.injectSteps[0].systemMessage.systemMessage, /UI Craft/);
  assert.match(bothRes.injectSteps[1].systemMessage.systemMessage, /【项目记忆】UI 面板禁区/);

  // 开启 1h 临时静默模式：UI Craft 跳过，通道 F 照常召回
  enableSilentMode({ dataDir: env.dataDir, now });
  const silentRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-silent',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '帮我重构前端页面 panel modal 的 dom 交互'
  }, { ...env, now: now + 1000 });
  assert.equal(silentRes.injectSteps?.length, 1);
  assert.match(silentRes.injectSteps[0].systemMessage.systemMessage, /【项目记忆】UI 面板禁区/);
});

test('预算裁剪与截断: memoryRecallMaxChars / memoryRecallMaxPerTurn 严格生效且跳过超预算后续条不消费去重', () => {
  const env = createRecallFixture();
  const now = 1_799_030_000_000;

  env.writeMemoryIndex([
    {
      id: 401,
      scope: 'project_private',
      title: '第一条较长项目记忆标题',
      guidance: '甲'.repeat(160),
      pathGlobs: [],
      errorHashes: [],
      keywords: ['alpha', 'beta'],
      lastHitMs: 2000
    },
    {
      id: 402,
      scope: 'project_private',
      title: '第二条项目记忆',
      guidance: '乙'.repeat(80),
      pathGlobs: [],
      errorHashes: [],
      keywords: ['alpha', 'beta'],
      lastHitMs: 1000
    }
  ]);

  // 设置 maxChars=145, maxPerTurn=3：第 1 条已约 137 字，第 2 条超出预算被跳过且不被标记去重
  saveSettings({
    modules: {
      quotaGuard: {
        evolution: {
          enabled: true,
          memoryRecallEnabled: true,
          memoryRecallMaxChars: 145,
          memoryRecallMaxPerTurn: 3
        }
      }
    }
  }, { dataDir: env.dataDir });

  const res1 = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-budget',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '测试 alpha beta 预算'
  }, { ...env, now });

  assert.equal(res1.injectSteps?.length, 1);
  const msg1 = res1.injectSteps[0].systemMessage.systemMessage;
  assert.ok(msg1.length <= 145, `实际长度 ${msg1.length} 不得超过 145`);
  assert.match(msg1, /第一条较长项目记忆标题/);
  assert.equal(msg1.includes('第二条项目记忆'), false);
  assert.deepEqual(getStateKey('conv-budget::memoryRecall', { dataDir: env.dataDir, now })?.ids, [401]);

  // 下一轮 402 仍可被正常召回
  const res2 = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-budget',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '继续测试 alpha beta'
  }, { ...env, now: now + 1000 });
  assert.equal(res2.injectSteps?.length, 1);
  assert.match(res2.injectSteps[0].systemMessage.systemMessage, /第二条项目记忆/);
  assert.deepEqual(
    getStateKey('conv-budget::memoryRecall', { dataDir: env.dataDir, now: now + 1000 })?.ids,
    [401, 402]
  );

  // 单条本身超出 maxChars=100 时必须截断至 <= 100
  saveSettings({
    modules: {
      quotaGuard: {
        evolution: {
          enabled: true,
          memoryRecallEnabled: true,
          memoryRecallMaxChars: 100,
          memoryRecallMaxPerTurn: 2
        }
      }
    }
  }, { dataDir: env.dataDir });

  const resSingleCap = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-single-cap',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: 'alpha beta'
  }, { ...env, now: now + 2000 });
  const msgSingle = resSingleCap.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(msgSingle.length > 0 && msgSingle.length <= 100, `单条截断后长度 ${msgSingle.length} 必须 <= 100`);
});

test('路径匹配边界: 256KB transcript 尾部、工作区外路径忽略、dryRun 跳过与 8ms 超时熔断 Fail-Open', () => {
  const env = createRecallFixture();
  const now = 1_799_040_000_000;
  clearMemoryIndexHookCache();

  env.writeMemoryIndex([
    {
      id: 501,
      scope: 'project_private',
      title: '核心模块规则',
      guidance: '修改 core 模块同步检查导出契约',
      pathGlobs: ['src/core/*.mjs'],
      errorHashes: [],
      keywords: [],
      lastHitMs: 3000
    }
  ]);

  // 1. 工具调用 dryRun=true 或工作区外路径不得误命中
  const outsideFile = join(env.root, 'outside', 'src', 'core', 'evil.mjs');
  env.writeTranscript('conv-edge', [
    { type: 'USER_INPUT', step_index: 1, content: '排查' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [
        { name: 'fast_apply_edits', args: { dryRun: true, edits: [{ path: 'src/core/ok.mjs' }] } },
        { name: 'edit_file', args: { Path: outsideFile } }
      ]
    }
  ]);
  const noHit = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-edge',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    lastUserInput: '排查'
  }, { ...env, now });
  assert.deepEqual(noHit, {});

  // 2. 超 256KB 头部旧记录不应读取，尾部真实工具调用正常命中
  const filler = 'x'.repeat(1024);
  const largeEntries = [];
  for (let i = 0; i < 290; i += 1) {
    largeEntries.push({ type: 'GENERIC', step_index: i + 1, content: filler });
  }
  largeEntries.push(
    { type: 'USER_INPUT', step_index: 300, content: '开始修改' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 301,
      tool_calls: [
        { name: 'call_mcp_tool', args: { ToolName: 'fast_read_files', Arguments: { paths: ['src/core/target.mjs'] } } }
      ]
    }
  );
  env.writeTranscript('conv-tail', largeEntries);

  // 注入 nowPerf 模拟超过 8ms 预算 -> 返回空 {} 且零写盘
  let perfCalls = 0;
  const settings = {
    enabled: true,
    modules: {
      quotaGuard: {
        enabled: true,
        evolution: { enabled: true, memoryRecallEnabled: true, memoryRecallMaxChars: 350, memoryRecallMaxPerTurn: 2 }
      }
    }
  };
  const timeoutRes = evaluateMemoryRecall(
    {
      conversationId: 'conv-tail',
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '继续'
    },
    { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now },
    {
      budgetMs: 8,
      nowPerf: () => {
        perfCalls += 1;
        return perfCalls === 1 ? 100 : 109;
      }
    }
  );
  assert.deepEqual(timeoutRes, {}, '超过 8ms 预算必须直接返回空 {}');
  assert.equal(getStateKey('conv-tail::memoryRecall', { dataDir: env.dataDir, now }), null);
  assert.equal(env.readPendingSignals().length, 0);

  // 正常预算下应命中 501
  const okRes = evaluateMemoryRecall(
    {
      conversationId: 'conv-tail',
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '继续'
    },
    { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now }
  );
  assert.equal(okRes.injectSteps?.length, 1);
  assert.match(okRes.injectSteps[0].systemMessage.systemMessage, /【项目记忆】核心模块规则/);

  // 3. 报错 + 路径叠加互不排斥（报错 100 + 路径 60..80 > 仅报错 100），且首轮 invocationNum=0 不读旧轮 transcript 报错/路径
  env.writeMemoryIndex([
    {
      id: 601,
      scope: 'project_private',
      title: '纯报错高历史记忆',
      guidance: '仅报错匹配',
      pathGlobs: [],
      errorHashes: [computeErrorFingerprint('Error: ECONNRESET in socket pool')],
      keywords: [],
      lastHitMs: 999999
    },
    {
      id: 602,
      scope: 'project_private',
      title: '报错加路径双重命中记忆',
      guidance: '报错与路径同时命中时叠加得分优先注入',
      pathGlobs: ['src/core/socket-pool.mjs'],
      errorHashes: [computeErrorFingerprint('Error: ECONNRESET in socket pool')],
      keywords: [],
      lastHitMs: 100
    }
  ]);
  env.writeTranscript('conv-combo', [
    { type: 'USER_INPUT', step_index: 1, content: '连接池报错' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [{ name: 'edit_file', args: { Path: 'src/core/socket-pool.mjs' } }]
    },
    { type: 'GENERIC', step_index: 3, content: 'Error: ECONNRESET in socket pool' }
  ]);
  // invocationNum=0 仅跑首轮关键词，不应被已有 transcript 误触发
  assert.deepEqual(dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-combo',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '新建任务随便问一下'
  }, { ...env, now }), {});

  const comboRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-combo',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    lastUserInput: '连接池报错'
  }, { ...env, now });
  assert.equal(comboRes.injectSteps?.length, 1);
  const comboLines = comboRes.injectSteps[0].systemMessage.systemMessage.split('\n\n');
  assert.equal(comboLines.length, 2);
  assert.match(comboLines[0], /^【项目记忆】报错加路径双重命中记忆：/);
  assert.match(comboLines[1], /^【项目记忆】纯报错高历史记忆：/);

  // 4. 异常注入 Fail-Open 绝不抛错
  const panicRes = evaluateMemoryRecall(
    {
      conversationId: 'conv-panic',
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: 'test'
    },
    { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now },
    {
      getHierarchy: () => {
        throw new Error('boom');
      }
    }
  );
  assert.deepEqual(panicRes, {});
});

test('回归 Major-3: toWorkspaceRelativePath 归约 .. 段并拦截工作区外与驱动器相对路径', () => {
  const env = createRecallFixture();
  const now = 1_799_050_000_000;
  clearMemoryIndexHookCache();

  env.writeMemoryIndex([
    {
      id: 701,
      scope: 'project_private',
      title: 'src 目录规则',
      guidance: '仅 src 下源码适用',
      pathGlobs: ['src/**'],
      errorHashes: [],
      keywords: [],
      lastHitMs: 5000
    },
    {
      id: 702,
      scope: 'project_private',
      title: 'docs 目录规则',
      guidance: '文档与代码同步更新',
      pathGlobs: ['docs/*.md'],
      errorHashes: [],
      keywords: [],
      lastHitMs: 1000
    }
  ]);

  // 1. 相对路径含 .. 越界（src/../../outside/secret.mjs）与驱动器相对路径（C:outside/secret.mjs）必须被忽略
  env.writeTranscript('conv-rel-escape', [
    { type: 'USER_INPUT', step_index: 1, content: '读取外部文件' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/../../outside/secret.mjs' } },
        { name: 'read_file', args: { Path: 'C:outside/secret.mjs' } }
      ]
    }
  ]);
  const escapeRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-rel-escape',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    lastUserInput: '读取外部文件'
  }, { ...env, now });
  assert.deepEqual(escapeRes, {}, '工作区外相对越界与驱动器相对路径必须零召回');

  // 2. 工作区内 src/../docs/a.md 归约后应命中 docs/*.md，不得误命中 src/**
  env.writeTranscript('conv-rel-norm', [
    { type: 'USER_INPUT', step_index: 1, content: '读取文档' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/../docs/a.md' } }
      ]
    }
  ]);
  const normRes = dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-rel-norm',
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    lastUserInput: '读取文档'
  }, { ...env, now });
  assert.equal(normRes.injectSteps?.length, 1);
  const normMsg = normRes.injectSteps[0].systemMessage.systemMessage;
  assert.match(normMsg, /【项目记忆】docs 目录规则/);
  assert.equal(normMsg.includes('src 目录规则'), false, '归约后为 docs/a.md，不得误命中 src/**');
});

test('回归: 公共 getHierarchy 冷读耗时不得挤占通道 F 自身 8ms 召回预算', () => {
  const env = createRecallFixture();
  const now = 1_799_060_000_000;
  clearMemoryIndexHookCache();

  env.writeMemoryIndex([
    {
      id: 801,
      scope: 'project_private',
      title: '预算隔离记忆',
      guidance: 'getHierarchy 慢查不应误杀通道 F 召回',
      pathGlobs: [],
      errorHashes: [],
      keywords: ['sqlite', 'lock'],
      lastHitMs: 1000
    }
  ]);

  let fakeClock = 1000;
  const settings = saveSettings({}, { dataDir: env.dataDir });
  const res = evaluateMemoryRecall(
    {
      conversationId: 'conv-budget-iso',
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '请排查 sqlite lock 报错'
    },
    { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now },
    {
      budgetMs: 8,
      nowPerf: () => {
        fakeClock += 1;
        return fakeClock;
      },
      getHierarchy: () => {
        // 模拟宿主冷读 state.vscdb 耗时 25ms
        fakeClock += 25;
        return { self: { isChild: false } };
      }
    }
  );
  assert.equal(res.injectSteps?.length, 1);
  assert.match(res.injectSteps[0].systemMessage.systemMessage, /【项目记忆】预算隔离记忆/);
});
