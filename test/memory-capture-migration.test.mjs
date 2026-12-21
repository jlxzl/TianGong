/**
 * 天工（TianGong）v0.23 脱敏、兜底补记、产品迁移、MCP 即时记忆工具与 CLI 单元测试
 * - 全部数据为合成样本（不含个人信息），使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import {
  createInboxProposal,
  insertFrictionSignals,
  listInboxProposals,
  listProjectMemories,
  openEvolutionDb,
  readEvolutionMeta,
  redactEvolutionSecrets,
  scanEvolutionSecrets
} from '../src/core/evolution-store.mjs';
import { createFallbackMemoryProposals, extractTranscriptFrictionSignals } from '../src/core/friction-collector.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import {
  buildIntentProposal,
  cleanUserInputText,
  detectCorrections,
  detectMemoryIntent,
  isMemoryWriteToolName
} from '../src/core/memory-intent.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import {
  detectCredentialLabel,
  findCredentials,
  redactCredentials,
  redactCredentialsDeep
} from '../src/core/privacy-redact.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { createTianGongMcpServer } from '../src/mcp/server.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// 合成凭据样本（仅测试用，不对应任何真实账号）
const FAKE_GH = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const FAKE_SK = 'sk-' + 'Zx8Cv6Bn4Mm2Ll0Kk9Jj7Hh5Gg3Ff1Dd2Ss';

test('统一凭据规则：密钥、令牌、口令、连接串四类脱敏，不误伤变量引用、类型声明与普通计数', () => {
  const cases = [
    [`token: ${FAKE_GH}`, '令牌'],
    [`apiKey = "${FAKE_SK}"`, '密钥'],
    ["$env:AppOptions__InitialAdminPassword='Adm1n#Pass'; dotnet run", '口令'],
    ['mysql --password=hunter22 -u root', '口令'],
    ['Server=db;Database=app;User Id=sa;Password=P@ssw0rd!;', '连接串'],
    ['postgres://admin:S3cretPw@db.local:5432/app', '连接串'],
    ['curl -H "Authorization: Bearer abcdefghijklmnop1234567890"', '令牌'],
    ['-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAuS1\n-----END ' + 'RSA PRIVATE KEY-----', '私钥']
  ];
  for (const [text, label] of cases) {
    const res = redactCredentials(text);
    assert.ok(res.count >= 1, `应识别：${text.slice(0, 30)}`);
    assert.ok(res.labels.includes(label), `${text.slice(0, 30)} 应归为 ${label}，实际 ${res.labels}`);
    assert.match(res.text, /\[已脱敏:/);
  }
  const safe = [
    'const password = getPassword();',
    'password: string',
    'token = process.env.GH_TOKEN',
    'TOKEN=${SECRET_TOKEN}',
    'password=<your-password>',
    'const tokenCount = 12345;',
    'maxTokens=4000',
    'secretKey = settings.secretKey',
    'git clone https://github.com/org/repo.git'
  ];
  for (const text of safe) {
    assert.equal(findCredentials(text).length, 0, `不应误报：${text}`);
  }
  assert.equal(detectCredentialLabel(`x ${FAKE_GH}`), '令牌');
  const deep = redactCredentialsDeep({ a: [`k=${FAKE_SK}`], b: { c: 'mysql --password=hunter22' } });
  assert.equal(deep.count, 2);
  assert.equal(JSON.stringify(deep.value).includes('hunter22'), false);
  // 幂等：已脱敏的文本不再重复命中
  assert.equal(redactCredentials(redactCredentials(`token: ${FAKE_GH}`).text).count, 0);
});

test('线索、提案入库前脱敏；存量扫描只报位置与类别；清洗后扫描为 0', () => {
  const dataDir = makeTempDir('tg-redact-');
  appendPendingSignal({ signalType: 'cmd_fail', target: `deploy --token ${FAKE_GH}`, payload: { command: `deploy --token ${FAKE_GH}` } }, { dataDir });
  const pendingRaw = readFileSync(getPendingSignalsPath(dataDir), 'utf8');
  assert.equal(pendingRaw.includes(FAKE_GH), false, 'Hook 追加的线索队列也必须脱敏');

  insertFrictionSignals([{ uid: 'u1', ts: Date.now(), signalType: 'cmd_fail', target: 'mysql --password=hunter22', payload: { errorSummary: `k=${FAKE_SK}` } }], { dataDir });
  createInboxProposal({ targetKind: 'memory_global', title: '连接约定', rationale: 'Server=db;User Id=sa;Password=P@ssw0rd!;', evidence: { quote: `token: ${FAKE_GH}` }, draftPayload: { guidance: '略' } }, { dataDir });
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0, '入库前已脱敏，扫描应为 0');

  // 模拟旧版本遗留的明文数据，再清洗
  const db = openEvolutionDb({ dataDir });
  try {
    db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('legacy', 1, 'cmd_fail', '', ?)")
      .run(JSON.stringify({ command: `npm publish --token ${FAKE_GH}` }));
  } finally {
    db.close();
  }
  const scan = scanEvolutionSecrets({ dataDir });
  assert.equal(scan.total, 1);
  assert.equal(scan.findings[0].table, 'friction_signals');
  assert.equal(JSON.stringify(scan).includes(FAKE_GH), false, '扫描结果不得回显凭据原文');
  const cleaned = redactEvolutionSecrets({ dataDir });
  assert.equal(cleaned.redacted, 1);
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0);
});

test('记忆意图与纠正识别：触发词、长任务说明不计、纠正只看追问、记忆写入工具名识别', () => {
  const intents = [
    '对了，你记一下每次发版的更新内容都直接写在发布信息里面',
    '记一下，以后优化这些技能的时候都要注意',
    '你先总结并记一下本次的总结，免得下次又要重新讨论',
    '@[Quote] 记一下吧',
    '要记住，前端交互要按场景选组件',
    '避免以后再犯',
    '你帮我记下来吧',
    '下次别再忘了更新文档',
    '以后都先跑定向单测'
  ];
  for (const text of intents) assert.ok(detectMemoryIntent(text), `应识别记忆意图：${text}`);
  assert.equal(detectMemoryIntent('今天把接口改完'), '');
  assert.equal(detectMemoryIntent('记一下' + '很长的任务说明'.repeat(60)), '', '超过 300 字的消息不按记忆意图计');
  assert.equal(cleanUserInputText('<USER_REQUEST>\n记一下\n</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>'), '记一下');

  assert.deepEqual(detectCorrections('先别动，先回答我的问题'), ['acted_before_answer']);
  assert.ok(detectCorrections('你又忘了输出结论').includes('missing_conclusion'));
  assert.ok(detectCorrections('文字被遮挡了').includes('ui_regression'));
  assert.deepEqual(detectCorrections('先别动', { isFollowUp: false }), [], '首条消息不按纠正计');

  assert.equal(isMemoryWriteToolName('memory_save'), true);
  assert.equal(isMemoryWriteToolName('mcp_tiangong_tiangong_memory_save'), true);
  assert.equal(isMemoryWriteToolName('memory_search'), false);

  const p = buildIntentProposal({ conversationId: 'c1', workspaceHash: 'w1', ts: 1, quote: '记一下', contextSummary: '发版说明直接写进发布信息', writes: ['CHANGELOG.md'] });
  assert.equal(p.targetKind, 'memory_private');
  assert.ok(p.draftPayload.guidance.startsWith('发版说明直接写进发布信息'), '原话过短时用上一条回复摘要补足');
  assert.ok(p.draftPayload.guidance.includes('CHANGELOG.md'));
  assert.equal(buildIntentProposal({ quote: '记一下全局偏好', ts: 2 }).targetKind, 'memory_global');
});

test('兜底补记按 §2.5 的内容路由：本轮写入全在工作区之外（如个人环境笔记）出全局提案，全局里本机事实为 reference、做法为 feedback；有一处写在工作区内仍为项目记忆', () => {
  const root = 'D:/work/demo-app';
  const base = { conversationId: 'c-route', workspaceHash: 'w-route', ts: 10, contextSummary: '本机 Valkey 服务端口改为 6380' };
  const machine = buildIntentProposal({ ...base, quote: '这是个真实用处，你记一下', workspaceRoot: root, writes: ['C:/Users/someone/notes/本机环境.md'] });
  assert.equal(machine.targetKind, 'memory_global', '写进个人笔记的本机环境事实出全局提案');
  assert.equal(machine.draftPayload.memoryType, 'reference');
  assert.equal(machine.workspaceHash, 'w-route', '保留来源工作区，审批时仍可改回项目记忆');
  assert.equal(machine.evidence.route, 'machine_fact');
  const pref = buildIntentProposal({ ...base, quote: '记一下，以后都先跑测试再提交', workspaceRoot: root, writes: ['C:/Users/someone/.config/agent/AGENTS.md'] });
  assert.equal(pref.targetKind, 'memory_global');
  assert.equal(pref.draftPayload.memoryType, 'feedback');
  assert.equal(pref.evidence.route, 'cross_project_preference');
  // 有一处写在工作区内（含相对路径）：按项目资料留指针，仍为项目记忆
  const mixed = buildIntentProposal({ ...base, quote: '记一下', workspaceRoot: root, writes: ['C:/Users/someone/notes/a.md', 'd:\\work\\demo-app\\docs\\deploy.md'] });
  assert.equal(mixed.targetKind, 'memory_private');
  assert.equal(buildIntentProposal({ ...base, quote: '记一下', workspaceRoot: root, writes: ['docs/deploy.md'] }).targetKind, 'memory_private');
  // 智能体的临时目录不算写入；没有写入或不知道工作区根目录时维持原判（项目记忆）
  assert.equal(buildIntentProposal({ ...base, quote: '记一下', workspaceRoot: root, writes: ['C:/Users/someone/.gemini/antigravity/brain/x/scratch.md'] }).targetKind, 'memory_private');
  assert.equal(buildIntentProposal({ ...base, quote: '记一下', workspaceRoot: root, writes: [] }).targetKind, 'memory_private');
  assert.equal(buildIntentProposal({ ...base, quote: '记一下', writes: ['C:/Users/someone/notes/a.md'] }).targetKind, 'memory_private');
  // 前缀相同的兄弟目录不算工作区内
  assert.equal(buildIntentProposal({ ...base, quote: '记一下', workspaceRoot: root, writes: ['D:/work/demo-app-old/readme.md'] }).targetKind, 'memory_global');
  // 没有工作区的会话：全局提案按内容定类型，不再写成 project
  assert.equal(buildIntentProposal({ quote: '记一下这台机器的代理端口', ts: 3 }).draftPayload.memoryType, 'reference');

  // 经兜底补记入库：采集器解析出的会话工作区根目录参与路由，提案能被收件箱接收
  const dataDir = makeTempDir('tg-fallback-route-');
  const sig = { signalType: 'memory_intent', conversationId: 'c-route', workspaceHash: 'w-route', ts: 20, target: '记一下', payload: { quote: '这是个真实用处，你记一下', saved: false, writes: ['C:/Users/someone/notes/本机环境.md'], contextSummary: '本机 Valkey 服务端口改为 6380' } };
  const res = createFallbackMemoryProposals([sig], { dataDir, now: Date.now(), resolveWorkspaceRoot: () => root });
  assert.equal(res.created, 1);
  const created = listInboxProposals({ dataDir, status: 'pending' })[0];
  assert.equal(created.targetKind, 'memory_global');
  assert.equal(created.draftPayload.memoryType, 'reference');
});

function entry(type, extra = {}) {
  return { type, created_at: '2026-12-10T08:00:00Z', ...extra };
}

function freshState() {
  return { offset: 0, lastMtimeMs: 0, lastSeenMs: 0, workspaceHash: '', pendingToolCalls: [], lastCommand: null, recentFailedCmds: [], editCounts: {}, emittedRepeats: [], evolveChecked: true, evolveExcluded: false, userTurns: 0, lastAssistantSummary: '', openIntent: null };
}

test('兜底补记：本轮没调 memory_save 时输出 memory_intent 线索（附脱敏原话与写入文件）；调用成功则标记已记下；纠正按类别输出', () => {
  const entries = [
    entry('USER_INPUT', { source: 'USER_EXPLICIT', content: '<USER_REQUEST>帮我实现发版脚本</USER_REQUEST>' }),
    entry('PLANNER_RESPONSE', { content: '已实现。发版说明会直接写进 Release 正文。', tool_calls: [] }),
    entry('USER_INPUT', { source: 'USER_EXPLICIT', content: `<USER_REQUEST>你记一下以后都这样做，token ${FAKE_GH} 别外传</USER_REQUEST>` }),
    entry('PLANNER_RESPONSE', { content: '', tool_calls: [{ name: 'write_to_file', args: { TargetFile: 'D:/repo/CHANGELOG.md' } }] }),
    entry('GENERIC', { content: 'Created file' }),
    entry('USER_INPUT', { source: 'USER_EXPLICIT', content: '<USER_REQUEST>记住：先回答再动手</USER_REQUEST>' }),
    entry('PLANNER_RESPONSE', { content: '', tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'tiangong_tiangong', ToolName: 'memory_save', Arguments: { type: 'feedback' } } }] }),
    entry('GENERIC', { content: '记忆已保存：项目记忆 #3（当场生效，可在天工面板撤销）' }),
    entry('USER_INPUT', { source: 'USER_EXPLICIT', content: '<USER_REQUEST>先别动，你还是没输出结论</USER_REQUEST>' }),
    entry('PLANNER_RESPONSE', { content: '', tool_calls: [{ name: 'memory_save', args: {} }] }),
    entry('GENERIC', { content: '记忆未保存：feedback 类记忆必须写清 why（为什么）' }),
    entry('USER_INPUT', { source: 'USER_EXPLICIT', content: '<USER_REQUEST>继续</USER_REQUEST>' })
  ];
  const state = freshState();
  const signals = extractTranscriptFrictionSignals(entries, state, { conversationId: 'conv-x', workspaceHash: 'ws-x', now: Date.parse('2026-12-10T08:01:00Z') });
  const intents = signals.filter((s) => s.signalType === 'memory_intent');
  assert.equal(intents.length, 2);
  assert.equal(intents[0].payload.saved, false);
  assert.deepEqual(intents[0].payload.writes, ['D:/repo/CHANGELOG.md']);
  assert.equal(intents[0].payload.quote.includes(FAKE_GH), false, '原话入线索前必须脱敏');
  assert.equal(intents[0].payload.contextSummary, '已实现。发版说明会直接写进 Release 正文。');
  assert.equal(intents[1].payload.saved, true, '本轮 memory_save 成功即视为已记下');
  const feedback = signals.filter((s) => s.signalType === 'user_feedback');
  assert.deepEqual([...new Set(feedback.map((s) => s.payload.category))].sort(), ['acted_before_answer', 'missing_conclusion', 'still_wrong']);
  const savedTurn = feedback.filter((s) => s.payload.quote.startsWith('记住'));
  assert.ok(savedTurn.length > 0 && savedTurn.every((s) => s.payload.saved === true), '本轮记下后纠正线索标记已记下');
  const failedTurn = feedback.filter((s) => s.payload.quote.startsWith('先别动'));
  assert.ok(failedTurn.length === 3 && failedTurn.every((s) => s.payload.saved === false), 'memory_save 失败不算记下');

  // 空闲超时收口：最后一轮没有后续用户消息时，10 分钟无活动后输出线索
  const tail = [entry('USER_INPUT', { source: 'USER_EXPLICIT', content: '记一下这个架构' })];
  const st2 = freshState();
  assert.equal(extractTranscriptFrictionSignals(tail, st2, { conversationId: 'c2', now: Date.parse('2026-12-10T08:01:00Z') }).length, 0);
  assert.ok(st2.openIntent);
  const later = extractTranscriptFrictionSignals([], st2, { conversationId: 'c2', now: Date.parse('2026-12-10T08:20:00Z') });
  assert.equal(later.length, 0, '没有新条目时由采集器负责空闲收口');

  // 生成待审提案：意图逐条、纠正按类别合并
  const dataDir = makeTempDir('tg-fallback-');
  const res = createFallbackMemoryProposals(signals, { dataDir, now: Date.now() });
  assert.equal(res.created >= 2, true);
  const again = createFallbackMemoryProposals(signals, { dataDir, now: Date.now() + 1000 });
  assert.equal(again.created, 0, '重复线索合并到已有待审提案');
  const proposals = listInboxProposals({ dataDir, status: 'pending' });
  const intentProposal = proposals.find((p) => p.evidence.source === 'memory_intent_fallback');
  assert.ok(intentProposal);
  assert.deepEqual(intentProposal.evidence.writes, ['D:/repo/CHANGELOG.md']);
  assert.equal(proposals.filter((p) => p.evidence.source === 'memory_intent_fallback').length, 1, '已记下的意图不生成提案');
});

function writeV1Db(dbPath) {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE friction_signals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL,
      workspace_hash TEXT NOT NULL DEFAULT '', conversation_id TEXT NOT NULL DEFAULT '', signal_type TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}', processed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE project_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      stack_tag TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, guidance TEXT NOT NULL,
      path_globs_json TEXT NOT NULL DEFAULT '[]', error_signatures_json TEXT NOT NULL DEFAULT '[]', keywords_json TEXT NOT NULL DEFAULT '[]',
      code_anchors_json TEXT NOT NULL DEFAULT '[]', source_evidence_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active',
      hit_count INTEGER NOT NULL DEFAULT 0, last_hit_ms INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE UNIQUE INDEX uq_mem ON project_memories(workspace_hash, scope, title);
    CREATE TABLE evolution_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, created_ms INTEGER NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      target_kind TEXT NOT NULL, title TEXT NOT NULL, rationale TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}',
      draft_payload_json TEXT NOT NULL, dedupe_key TEXT NOT NULL, estimated_token_tax INTEGER, status TEXT NOT NULL DEFAULT 'pending', decided_ms INTEGER);
    INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
  `);
  return db;
}

test('产品迁移（§2.6，通用规则）：天工经验转成记忆文件、审查清单桥接退役、外部副本删除、指纹补报错类别、工作区元信息迁入、存量清洗、幂等', () => {
  const base = makeTempDir('tg-product-mig-');
  const dataDir = join(base, 'plugin-data');
  const repo = join(base, 'Demo');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'tiangong-memory.json'), JSON.stringify({ version: 1, entries: [{ title: '仓库共享坑', guidance: '先跑定向单测' }] }), 'utf8');
  const repoHash = workspaceHash(repo);
  // 旧插件数据目录下的工作区元信息
  mkdirSync(join(dataDir, 'projects', repoHash), { recursive: true });
  writeFileSync(join(dataDir, 'projects', repoHash, 'workspace-meta.json'), JSON.stringify({ workspaceHash: repoHash, workspaceRoot: repo, name: 'Demo', lastEvolveReviewMs: 123 }), 'utf8');

  const db = writeV1Db(join(dataDir, 'db', 'evolution.db'));
  const ins = db.prepare(`INSERT INTO project_memories (scope, workspace_hash, source_type, category, title, guidance, error_signatures_json, keywords_json, created_ms, updated_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1700000000000, 1700000000000)`);
  ins.run('project_shared', repoHash, 'checklist_bridge', 'review_rule', '清单条目一', '审查清单条目', '[]', '[]');
  ins.run('project_shared', repoHash, 'checklist_bridge', 'review_rule', '清单条目二', '审查清单条目', '[]', '[]');
  ins.run('project_private', repoHash, 'claude_bridge', 'project', '外部副本', '来自外部记忆', '[]', '[]');
  ins.run('global', '', 'native', 'powershell_cli', 'PowerShell 内联脚本', 'pwsh 会提前解析 node -e 里的方括号', JSON.stringify(['00aa11bb22cc33dd']), JSON.stringify(['node -e']));
  ins.run('global', '', 'native', 'nodejs_esm', '临时脚本裸导入', '改用 file:/// 绝对 URL', JSON.stringify(['Error [ERR_MODULE_NOT_FOUND]']), '[]');
  ins.run('project_private', repoHash, 'native', 'decision', '项目决策', '接口统一返回 ok/data', '[]', '[]');
  ins.run('project_shared', repoHash, 'native', 'testing', '仓库共享坑', '先跑定向单测', '[]', '[]');
  db.prepare(`INSERT INTO friction_signals (uid, ts, signal_type, fingerprint, payload_json) VALUES ('s1', 1, 'cmd_fail', '00aa11bb22cc33dd', ?)`)
    .run(JSON.stringify({ errorSummary: "Command exited with code 1. ParserError: Missing type name after '['" }));
  db.prepare(`INSERT INTO friction_signals (uid, ts, signal_type, fingerprint, payload_json) VALUES ('s2', 2, 'cmd_fail', 'ffff', ?)`)
    .run(JSON.stringify({ command: `npm publish --token ${FAKE_GH}` }));
  db.close();

  const res = runProductMigration({ dataDir, now: 1800000000000 });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'migrated');
  const m = res.report.memories;
  assert.equal(m.convertedToFiles, 3, '全局 2 条 + 项目私有 1 条写成记忆文件');
  assert.equal(m.repoShared, 1);
  assert.equal(m.repoSharedPresent, 1, '仓库共享经验以仓库 .tiangong/memory.json 为内容层');
  assert.equal(m.retiredChecklist, 2);
  assert.equal(m.deletedExternalCopies, 1);
  assert.equal(m.failed, 0);
  assert.equal(res.report.workspaceMetas.migrated, 1);
  assert.equal(existsSync(join(dataDir, 'projects', repoHash, 'workspace-meta.json')), false, '旧工作区元信息迁入后删除');
  assert.equal(res.report.errorCategoriesFromSignals, 1);
  assert.equal(res.report.redaction.redacted, 1);
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0);
  assert.equal(existsSync(join(repo, '.tiangong', 'memory.json')), true, '仓库文件随迁移移到 .tiangong');

  const rows = listProjectMemories({ dataDir });
  assert.equal(rows.length, 4);
  assert.equal(rows.some((r) => r.sourceType !== 'native'), false);
  const ps = rows.find((r) => r.title === 'PowerShell 内联脚本');
  assert.deepEqual(ps.errorCategories, ['pwsh_parser_error'], '按指纹对应线索补报错类别');
  assert.deepEqual(ps.hosts, ['antigravity'], '宿主命令行写法类经验标注宿主');
  assert.ok(existsSync(ps.filePath));
  const esm = rows.find((r) => r.title === '临时脚本裸导入');
  assert.ok(esm.keywords.includes('Error [ERR_MODULE_NOT_FOUND]'));
  assert.deepEqual(esm.errorCategories, ['module_not_found']);
  const home = resolveTiangongHomeForData(dataDir);
  assert.ok(readdirSync(join(home, 'memory', 'global')).includes('MEMORY.md'));
  const proj = rows.find((r) => r.title === '项目决策');
  assert.ok(existsSync(proj.filePath));
  assert.equal(JSON.parse(readFileSync(join(proj.filePath, '..', 'workspace.json'), 'utf8')).lastEvolveReviewMs, 123);

  assert.equal(readEvolutionMeta('product_migration', { dataDir }), '1');
  assert.equal(readMigrationStatus(home).product.status, 'done');
  assert.equal(runProductMigration({ dataDir }).state, 'already', '幂等');
  assert.equal(res.report.legacyBackup.state, 'moved');
  assert.equal(res.report.legacyBackup.redaction.ok, true);
  assert.equal(existsSync(join(res.report.legacyBackup.backupDir, 'evolution.db')), true, '旧库清洗后保留为备份');
  assert.equal(existsSync(join(dataDir, 'db', 'evolution.db')), false, '旧位置不留原文');
});

async function connectMcp(dataDir) {
  const server = createTianGongMcpServer({ dataDir, sidecarRequestFn: async () => ({ ok: true, data: {} }) });
  const client = new Client({ name: 'tiangong-memory-test', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

test('MCP 即时记忆工具：memory_save 成功文本以「记忆已保存」开头、失败以「记忆未保存」开头；get / search / update / forget；自动记忆开关', async () => {
  const dataDir = makeTempDir('tg-mcp-mem-');
  const ws = join(makeTempDir('tg-mcp-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const session = await connectMcp(dataDir);
  try {
    const listed = await session.client.listTools();
    assert.deepEqual(
      listed.tools.filter((t) => t.name.startsWith('memory_')).map((t) => t.name).sort(),
      ['memory_forget', 'memory_get', 'memory_save', 'memory_search', 'memory_update']
    );
    const saveTool = listed.tools.find((t) => t.name === 'memory_save');
    assert.ok(saveTool.description.includes('why'));

    const saved = await session.client.callTool({ name: 'memory_save', arguments: { type: 'feedback', title: '提问先回答', body: '用户提问时先回答再动手', why: '用户多次纠正', howToApply: '最后一条消息是提问时', workspaceRoot: ws } });
    assert.equal(saved.isError, undefined);
    assert.match(saved.content[0].text, /^记忆已保存：项目记忆 #\d+/);
    const id = saved.structuredContent.id;

    const bad = await session.client.callTool({ name: 'memory_save', arguments: { type: 'feedback', title: 't', body: 'b', workspaceRoot: ws } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /^记忆未保存：/);

    const secret = await session.client.callTool({ name: 'memory_save', arguments: { type: 'reference', title: '令牌', body: `用 ${FAKE_GH} 调用`, scope: 'global' } });
    assert.equal(secret.isError, true);
    assert.equal(secret.content[0].text.includes(FAKE_GH), false);

    const db = openEvolutionDb({ dataDir });
    try { db.prepare("UPDATE project_memories SET health='outdated' WHERE id=?").run(id); }
    finally { db.close(); }
    const got = await session.client.callTool({ name: 'memory_get', arguments: { ids: [id] } });
    assert.match(got.content[0].text, /待核实/);
    assert.match(got.content[0].text, /为什么：用户多次纠正/);
    const found = await session.client.callTool({ name: 'memory_search', arguments: { query: '先回答', workspaceRoot: ws } });
    assert.match(found.content[0].text, /待核实/);
    assert.match(found.content[0].text, new RegExp(`#${id} \\[feedback\\]`));
    const upd = await session.client.callTool({ name: 'memory_update', arguments: { id, body: '用户提问时必须先回答', reason: '措辞更准确' } });
    assert.match(upd.content[0].text, /^记忆已修订/);
    const fg = await session.client.callTool({ name: 'memory_forget', arguments: { id, reason: '已写进项目规则' } });
    assert.match(fg.content[0].text, /^记忆已删除/);

    saveSettings({ modules: { quotaGuard: { evolution: { instantMemoryEnabled: false } } } }, { dataDir });
    const off = await session.client.callTool({ name: 'memory_save', arguments: { type: 'lesson', title: 't', body: 'b', scope: 'global' } });
    assert.equal(off.isError, true);
    assert.equal(off.structuredContent.code, 'MEMORY_DISABLED');
  } finally {
    await session.close();
  }
});

test('evolution-cli：migrate / migration-status / scan-secrets（有命中退出码 2）/ redact-secrets / reconcile', async () => {
  const dataDir = makeTempDir('tg-cli-mem-');
  insertFrictionSignals([{ uid: 'c1', ts: Date.now(), signalType: 'cmd_fail', target: 'x', payload: {} }], { dataDir });
  const outputs = [];
  const run = (argv) => runEvolutionCli(argv, { dataDir, stdout: (t) => outputs.push(t) });

  assert.equal(await run(['migrate', '--json']), 0);
  assert.equal(JSON.parse(outputs.pop()).state, 'migrated');
  assert.equal(await run(['migration-status', '--json']), 0);
  assert.equal(JSON.parse(outputs.pop()).product.status, 'done');

  assert.equal(await run(['scan-secrets', '--json']), 0);
  assert.equal(JSON.parse(outputs.pop()).clean, true);
  const db = openEvolutionDb({ dataDir });
  try {
    db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('leak', 1, 'cmd_fail', ?, '{}')").run(`git push --token ${FAKE_GH}`);
  } finally {
    db.close();
  }
  assert.equal(await run(['scan-secrets', '--json']), 2);
  const scanOut = outputs.pop();
  assert.equal(JSON.parse(scanOut).total, 1);
  assert.equal(scanOut.includes(FAKE_GH), false);
  assert.equal(await run(['redact-secrets', '--json']), 0);
  assert.equal(JSON.parse(outputs.pop()).redacted, 1);
  assert.equal(await run(['scan-secrets', '--json']), 0);
  outputs.pop();
  assert.equal(await run(['reconcile', '--json']), 0);
  assert.equal(JSON.parse(outputs.pop()).ok, true);
});
