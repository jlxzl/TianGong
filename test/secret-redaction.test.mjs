/**
 * 天工（TianGong）凭据脱敏与存量清洗回归测试
 * - 覆盖：命令行口令与中文标签等写法、误报样本、长文本耗时、入库前脱敏与拒收、触发器不收凭据片段、
 *   产品迁移先清洗再写记忆文件、清洗失败不写完成标记、redact-secrets 全范围清洗、scan-secrets 只读与覆盖备份、
 *   旧库备份只留清洗后的副本、采集器先脱敏后截断、送达预算与常驻规则读取上限
 * - 全部凭据样本为合成值（不对应任何真实账号），使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { extractBacktickTriggers } from '../src/core/claude-source.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { relocateTiangongData } from '../src/core/data-relocation.mjs';
import { getHomeEvolutionDbPath, getLegacyEvolutionDbPath, resetEvolutionDbLocationCache } from '../src/core/evolution-db-location.mjs';
import {
  createInboxProposal,
  getEvolutionDbPath,
  getMemoryIndexPath,
  insertFrictionSignals,
  listInboxProposals,
  listProjectMemories,
  mergePendingSignalsFile,
  openEvolutionDb,
  readEvolutionMeta,
  scanEvolutionSecrets,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { extractTranscriptFrictionSignals, sanitizeSessionState } from '../src/core/friction-collector.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { forgetMemory, getMemories, saveMemory, searchMemoryEntries } from '../src/core/memory-service.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { findCredentials, redactCredentials } from '../src/core/privacy-redact.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { collectResidentCorpus, MAX_REFERENCED_TOTAL_BYTES } from '../src/core/resident-rules.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { evaluateMemoryDeliveryPreInvocation, getMemoryIndexPathForHook } from '../src/modules/quota-guard/memory-delivery.mjs';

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
const PW = 'Pz8!kLm2Qa';
const DIGITS = '5566778899';
const GH = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const GH2 = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
const AKIA = 'AKIA' + 'Q7W3E9R1T5Y2U8I4';

function fileContains(p, needle) {
  return existsSync(p) && readFileSync(p).includes(Buffer.from(needle, 'utf8'));
}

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

/**
 * 旧版（0.22.x）插件数据目录：一条带凭据的全局经验（正文与两条只差令牌的报错签名）+ 一条带口令的命令失败线索
 */
function seedLegacyPluginData(dataDir) {
  const db = writeV1Db(getLegacyEvolutionDbPath({ dataDir }));
  db.prepare(`INSERT INTO project_memories (scope, workspace_hash, source_type, category, title, guidance, error_signatures_json, keywords_json, created_ms, updated_ms)
    VALUES ('global', '', 'native', 'nodejs_esm', '发布令牌', ?, ?, '[]', 1700000000000, 1700000000000)`)
    .run(`发布时用 ${GH} 调用接口`, JSON.stringify([`Error: bad credentials ${GH}`, `Error: bad credentials ${GH2}`]));
  db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('legacy-1', 1, 'cmd_fail', ?, ?)")
    .run(`sqlcmd -S . -U sa -P "${PW}"`, JSON.stringify({ command: `redis-cli -a ${DIGITS} ping`, errorSummary: `token ${GH}` }));
  db.close();
}

// =============================================================================
// 规则
// =============================================================================

test('统一凭据规则：命令行短参数口令、PowerShell 口令参数与明文 SecureString、curl -u、空用户名连接串、中文标签、Windows 斜杠参数都能识别', () => {
  const cases = [
    `sqlcmd -S . -U sa -P "${PW}" -Q "select 1"`,
    `redis-cli -h 127.0.0.1 -a ${DIGITS} ping`,
    `valkey-cli -a ${DIGITS} KEYS 'x:*'`,
    'mysql -uroot -pPz8kLm2Qa db',
    'mysql -u root -p Hunter2024',
    `docker login -u bob -p ${PW} registry.example.invalid`,
    `sshpass -p '${PW}' ssh root@host`,
    `curl -u bob:${PW} https://api.example.invalid`,
    `Invoke-Sqlcmd -Username sa -Password '${PW}' -Query "select 1"`,
    'New-LocalUser -Name svc -Password Hunter2024!',
    `ConvertTo-SecureString '${PW}' -AsPlainText -Force`,
    `$s = '${PW}' | ConvertTo-SecureString -AsPlainText -Force`,
    `redis://:${PW}@127.0.0.1:6379/0`,
    `数据库密码是 ${PW}`,
    `密码：${PW}，别外传`,
    '口令 7166766',
    'psexec \\\\host -u admin /p:Hunter2024!',
    'cmdkey /add:srv /user:admin /pass:Hunter2024!',
    `msbuild /p:Password=${PW} /t:Build`,
    'DB_PASS=Hunter2024',
    'export MYSQL_PWD=Hunter2024',
    'PASSWORD=postgresadmin',
    "password => 'Hunter2024!'",
    'keytool -list -keystore k.jks -storepass Hunter2024',
    'openssl pkcs12 -export -in a.crt -passout pass:Hunter2024 -out a.p12',
    '127.0.0.1:6379,password=7166766,defaultDatabase=15',
    '{\\"password\\":\\"Hunter2024!\\"}',
    `-----BEGIN ${'RSA PRIVATE KEY'}----- MIIEpAIBAAKCAQEA${'Ab12'.repeat(10)}Qk9aXwv ...`
  ];
  for (const text of cases) {
    const res = redactCredentials(text);
    assert.ok(res.count >= 1, `应识别：${text.slice(0, 40)}`);
    for (const secret of [PW, DIGITS, 'Hunter2024', 'Pz8kLm2Qa', '7166766', 'postgresadmin']) {
      assert.equal(res.text.includes(secret), false, `脱敏后不得残留原文：${text.slice(0, 40)}`);
    }
  }
  // 逗号分隔的连接串只脱敏口令本体，其后的选项保留
  assert.equal(redactCredentials('127.0.0.1:6379,password=7166766,defaultDatabase=15').text, '127.0.0.1:6379,password=[已脱敏:连接串],defaultDatabase=15');
});

test('统一凭据规则：误报样本不命中（ssh -p 22、mkdir -p、Select-String -Pattern、git tag -a、计数字段、凭据文件路径、颜色值、三元与代码表达式、测试报告 PASS 行等）', () => {
  const safe = [
    'ssh -p 22 user@host',
    'mkdir -p dist/a',
    'scp -P 2222 a host:/tmp',
    'Select-String -Pattern "x"',
    'git tag -a v1 -m "release"',
    'maxToken=128000',
    '"inputToken": 1234567',
    'GOOGLE_APPLICATION_CREDENTIALS=C:/keys/sa.json',
    'Basic authenticationSchemeHandler',
    'x-api-key: 12345',
    '"secret": 500000',
    'mysql -u root -p mydb',
    'docker run -p 8080:80 nginx',
    'docker login --password-stdin',
    'bypass=Hunter2024',
    'password = userPassword',
    'Invoke-Sqlcmd -Password $pw',
    'msbuild /p:Configuration=Release',
    'ConvertTo-SecureString $plain -AsPlainText -Force',
    'curl -u $USER:$PASS https://x.example.invalid',
    "pass: '#009E73'",
    '--color-pass: #009E73;',
    "const verdictClass = energy.passed ? 'badge--pass' : 'badge--fail';",
    'const auditPass = violations === 0 && !hasStall;',
    'var pass = !notRecovered && hasRec;',
    'Step 1 PASS: https://example.invalid/page loaded',
    'Culture=neutral, PublicKeyToken=adb9793829ddae60',
    "SitesPasscode: 'sites:passcode'",
    'export const getSitePasscode = <ThrowOnError extends boolean = false>(options) => {}',
    'var token = httpContext.Request.Query["access_token"].ToString();',
    'useFieldToken: !options.fieldToken,',
    '<Checkbox v-model:checked="row.isSecret" :disabled="!isAdmin">',
    'Password = TestAppFactory.TestAdminPassword',
    'new LoginRequest { Username = username, Password = password }',
    "$hasPass = ($out | Select-String '^password=').Count -gt 0; Select-String '^username='",
    '--admin-pass ADMIN_PASS 管理员密码',
    '请选择密钥 fde-keypair 要绑定的主机',
    '现场令牌 HMAC-SHA256 签名密钥提供器',
    '密码 PBKDF2 哈希值',
    '"密码" [ref=e5]: admin',
    '密码错误次数 3',
    '令牌数 128000',
    'apiKey=YOUR_GEMINI_API_KEY_HERE&model=x'
  ];
  for (const text of safe) {
    assert.deepEqual(findCredentials(text).map((f) => f.id), [], `不应误报：${text}`);
  }
});

test('统一凭据规则：前缀类密钥不区分大小写，报错文本小写归一化后仍能识别', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + 'A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t8U9v0abc';
  for (const text of [
    `error: invalid key ${AKIA.toLowerCase()} for bucket`,
    `error: 401 token ${jwt.toLowerCase()} expired`,
    `error: api key aiza${'a1b2c3d4e5f6g7h8j9k0l1m2n3p4q5r6s7t'} invalid`,
    `error: cannot parse -----begin rsa private key----- miiepaibaakcaqeaa1b2c3d4e5f6g7h8j9k0 -----end rsa private key-----`
  ]) {
    assert.ok(findCredentials(text).length >= 1, `应识别：${text.slice(0, 40)}`);
  }
  assert.deepEqual(findCredentials('AsiaPacificRegions area'), [], '普通单词不按小写密钥误报');
});

test('统一凭据规则：长文本耗时保持线性（点分、短横线、重复命令名 50KB 各不超过 100ms）', () => {
  const cases = [
    'a.'.repeat(25000),
    'a-'.repeat(25000),
    'http://x ' + 'a.'.repeat(25000),
    'docker '.repeat(7200),
    'curl -u '.repeat(6400),
    'ConvertTo-SecureString -AsPlainText '.repeat(1400),
    'password: '.repeat(5000),
    '密码'.repeat(25000)
  ];
  for (const text of cases) {
    const t0 = performance.now();
    redactCredentials(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 100, `${text.slice(0, 20)}… 耗时 ${ms.toFixed(1)}ms`);
  }
});

// =============================================================================
// 入库前脱敏与拒收
// =============================================================================

test('入库前脱敏：线索（入队与归并）、提案（含标题）与即时记忆对命令行口令同样脱敏或拒收，计数字段不再误拒', () => {
  const dataDir = makeTempDir('tg-redact-ingest-');
  const ws = join(makeTempDir('tg-redact-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const texts = [`sqlcmd -S . -U sa -P "${PW}" -Q "select 1"`, `redis-cli -h 127.0.0.1 -a ${DIGITS} ping`];
  texts.forEach((t, i) => appendPendingSignal({ signalType: 'cmd_fail', conversationId: `c${i}`, target: t, payload: { command: t, output: `failed: ${t}` }, ts: Date.now() }, { dataDir }));
  const queue = readFileSync(getPendingSignalsPath(dataDir), 'utf8');
  assert.equal(queue.includes(PW) || queue.includes(DIGITS), false, '待归并队列里不得有口令原文');
  mergePendingSignalsFile({ dataDir, skipIfLocked: false });

  const prop = createInboxProposal({
    targetKind: 'memory_private',
    workspaceHash: 'ws000000000000aa',
    title: `提案标题 ${GH}`,
    rationale: texts.join('\n'),
    evidence: { quote: texts.join('\n') },
    draftPayload: { title: `提案标题 ${GH}`, guidance: texts.join('\n') }
  }, { dataDir, skipIfLocked: false });
  assert.ok(prop.id > 0);
  assert.equal(listInboxProposals({ dataDir })[0].title.includes(GH), false, '提案标题入库前脱敏');

  const dbFile = getEvolutionDbPath(dataDir);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const dump = [
    ...db.prepare('SELECT target, payload_json FROM friction_signals').all().map((r) => `${r.target}\n${r.payload_json}`),
    ...db.prepare('SELECT title, rationale, evidence_json, draft_payload_json FROM evolution_inbox').all().map((r) => Object.values(r).join('\n'))
  ].join('\n');
  db.close();
  for (const secret of [PW, DIGITS, GH]) assert.equal(dump.includes(secret), false, `库里不得有原文：${secret.slice(0, 4)}`);

  for (const field of ['title', 'body', 'why', 'howToApply', 'description']) {
    for (const text of texts) {
      const args = { type: 'feedback', title: '测试记忆', body: '正文', why: '原因说明', howToApply: '适用条件', workspaceRoot: ws, [field]: field === 'title' ? `标题 ${text}`.slice(0, 120) : text };
      const res = saveMemory(args, { dataDir, actor: 'model', source: 'memory_save' });
      assert.equal(res.code, 'SECRET_DETECTED', `${field} 含口令应拒收`);
    }
  }
  const ok = saveMemory({ type: 'lesson', title: '上下文上限', body: 'maxToken=128000 时截断，"inputToken": 1234567 只是计数', workspaceRoot: ws }, { dataDir, actor: 'model' });
  assert.equal(ok.ok, true, '计数字段不按口令拒收');
});

test('触发器不收凭据片段：记忆写入丢弃含凭据的触发器并脱敏标题，Claude 记忆反引号里的令牌不抽成关键词；memory_forget 原因与 memory_search 检索词含凭据时拒收', () => {
  const dataDir = makeTempDir('tg-redact-trigger-');
  const up = upsertProjectMemory({ scope: 'global', title: `记忆标题 ${GH}`, guidance: '正文', keywords: [`令牌 ${GH}`, 'npm publish'], errorSignatures: [`Error: bad credentials ${GH2}`] }, { dataDir });
  assert.ok(up.id > 0);
  const mem = listProjectMemories({ dataDir, ids: [up.id] })[0];
  assert.equal(mem.title.includes(GH), false, '标题入库前脱敏');
  assert.deepEqual(mem.keywords, ['npm publish'], '含凭据的关键词与报错原文不作为触发器');
  assert.equal(JSON.stringify(mem.triggers).includes('ghp_'), false);

  const { keywords } = extractBacktickTriggers(`调用时带上 \`${GH}\`，构建用 \`npm run build\`，再跑 \`npm run build\``);
  assert.equal(keywords.some((k) => k.includes('ghp_')), false, '反引号里的令牌不抽成关键词');

  const forget = forgetMemory({ id: up.id, reason: `令牌 ${GH} 已轮换` }, { dataDir, actor: 'model' });
  assert.equal(forget.code, 'SECRET_DETECTED');
  assert.ok(listProjectMemories({ dataDir, ids: [up.id] })[0], '拒收时不删除');
  const search = searchMemoryEntries({ query: GH }, { dataDir });
  assert.equal(search.code, 'SECRET_DETECTED');
});

// =============================================================================
// 产品迁移与存量清洗
// =============================================================================

test('产品迁移：先清洗再写记忆文件，含凭据的旧经验写出的文件、送达索引与 memory_get 都不含原文；报错签名只差令牌部分也不撞唯一键', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-redact-mig-'), 'plugin-data');
  seedLegacyPluginData(dataDir);
  const res = runProductMigration({ dataDir, now: 1800000000000 });
  assert.equal(res.ok, true, JSON.stringify(res.report?.error || res.error || ''));
  assert.equal(res.state, 'migrated');
  assert.equal(res.report.redaction.ok, true);
  assert.ok(res.report.redaction.redacted >= 1);

  const mem = listProjectMemories({ dataDir }).find((m) => m.title === '发布令牌');
  assert.ok(mem && existsSync(mem.filePath), '旧经验写成记忆文件');
  assert.equal(readFileSync(mem.filePath, 'utf8').includes('ghp_'), false, '记忆文件不得含令牌原文');
  assert.deepEqual(mem.keywords, [], '只差令牌的两条报错原文不移入关键词');
  const got = getMemories({ ids: [mem.id] }, { dataDir });
  assert.equal(JSON.stringify(got).includes('ghp_'), false, 'memory_get 不返回原文');
  const globalIndex = getMemoryIndexPathForHook('_global', { dataDir });
  assert.ok(existsSync(globalIndex), '迁移后重建全局送达索引');
  assert.equal(readFileSync(globalIndex, 'utf8').includes('ghp_'), false, '送达索引不含原文');
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0);
  const homeDb = getHomeEvolutionDbPath({ dataDir });
  for (const p of [homeDb, `${homeDb}-wal`]) {
    for (const secret of [GH, GH2, PW, DIGITS]) assert.equal(fileContains(p, secret), false, `新库文件字节里不得残留原文：${p}`);
  }
});

test('存量清洗没完成时产品迁移不写完成标记，下次重试成功', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-redact-migfail-'), 'plugin-data');
  seedLegacyPluginData(dataDir);
  const legacy = new DatabaseSync(getLegacyEvolutionDbPath({ dataDir }));
  legacy.exec("CREATE TRIGGER block_signal_update BEFORE UPDATE ON friction_signals BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
  legacy.close();

  const first = runProductMigration({ dataDir, now: 1800000000000 });
  assert.equal(first.ok, false);
  assert.equal(first.state, 'redaction_failed');
  assert.notEqual(readEvolutionMeta('product_migration', { dataDir }), '1', '清洗失败不写完成标记');
  assert.equal(readMigrationStatus(resolveTiangongHomeForData(dataDir)).product.status, 'failed');
  assert.ok(scanEvolutionSecrets({ dataDir }).total > 0, '没清洗掉的仍能扫出来');

  const db = openEvolutionDb({ dataDir });
  db.exec('DROP TRIGGER block_signal_update;');
  db.close();
  // 新库修复后，旧库备份仍受同一个触发器阻止，不能提前宣告迁移完成。
  const blocked = runProductMigration({ dataDir, now: 1800000030000 });
  assert.equal(blocked.state, 'redaction_failed');
  assert.notEqual(readEvolutionMeta('product_migration', { dataDir }), '1');
  const staged = join(resolveTiangongHomeForData(dataDir), 'backups', '.relocating', 'evolution.db');
  assert.equal(existsSync(staged), true);
  const retry = new DatabaseSync(staged);
  retry.exec('DROP TRIGGER block_signal_update;');
  retry.close();
  const second = runProductMigration({ dataDir, now: 1800000060000 });
  assert.equal(second.state, 'migrated');
  assert.equal(readEvolutionMeta('product_migration', { dataDir }), '1');
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0);
});

test('数据归位：旧库移入备份时只保留清洗后的副本（字节级无原文、空闲页无残留），scan-secrets 覆盖备份', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-redact-reloc-'), 'plugin-data');
  seedLegacyPluginData(dataDir);
  const migrated = runProductMigration({ dataDir, now: 1800000000000 });
  assert.equal(migrated.state, 'migrated');
  assert.equal(migrated.report.legacyBackup.state, 'moved');
  assert.equal(migrated.report.legacyBackup.redaction.ok, true);
  const reloc = relocateTiangongData({ dataDir, now: 1800000100000 });
  assert.equal(reloc.report.evolutionDb.state, 'nothing', '含凭据的旧库在迁移完成前已核验并归位');
  const backupDb = join(migrated.report.legacyBackup.backupDir, 'evolution.db');
  assert.ok(existsSync(backupDb));
  for (const p of [backupDb, `${backupDb}-wal`, `${backupDb}-journal`]) {
    for (const secret of [GH, GH2, PW, DIGITS]) assert.equal(fileContains(p, secret), false, `备份字节里不得残留原文：${p}`);
  }
  const check = new DatabaseSync(backupDb, { readOnly: true });
  assert.equal(check.prepare('SELECT COUNT(*) AS c FROM friction_signals').get().c, 1, '备份保留全部数据，只清洗凭据');
  check.close();
  const scan = scanAllSecrets({ dataDir });
  assert.equal(scan.backups.total, 0);
  assert.equal(scan.total, 0, JSON.stringify({ db: scan.database.byTable, residue: scan.database.residue, files: scan.memoryFiles, caches: scan.hostCaches }));
});

test('redact-secrets：清洗数据库、记忆文件（同步内容哈希）、宿主缓存、待归并队列与旧备份并重建送达索引；scan-secrets 严格只读', async () => {
  resetEvolutionDbLocationCache();
  const base = makeTempDir('tg-redact-all-');
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'Repo');
  mkdirSync(ws, { recursive: true });

  // 只读：旧库还没迁移时扫描不迁移、不升级库结构
  seedLegacyPluginData(dataDir);
  const legacyPath = getLegacyEvolutionDbPath({ dataDir });
  const legacyHash = createHash('sha256').update(readFileSync(legacyPath)).digest('hex');
  const readOnlyScan = scanEvolutionSecrets({ dataDir });
  assert.ok(readOnlyScan.total > 0);
  assert.equal(existsSync(getHomeEvolutionDbPath({ dataDir })), false, '扫描不触发旧库迁移');
  assert.equal(createHash('sha256').update(readFileSync(legacyPath)).digest('hex'), legacyHash, '扫描不改旧库');

  assert.equal(runProductMigration({ dataDir, now: 1800000000000 }).state, 'migrated');
  const saved = saveMemory({ type: 'lesson', title: '构建前清缓存', body: '先删 dist 再构建', workspaceRoot: ws }, { dataDir, actor: 'model' });
  assert.equal(saved.ok, true);
  // 模拟旧版本写下的原文：记忆文件（与索引同步）、库里的线索、宿主缓存、待归并队列、旧备份
  const fileText = readFileSync(saved.filePath, 'utf8').replace('先删 dist 再构建', `先删 dist 再构建，发布令牌 ${GH}`);
  writeFileSync(saved.filePath, fileText, 'utf8');
  const db = openEvolutionDb({ dataDir });
  db.prepare('UPDATE project_memories SET content_hash = ? WHERE id = ?').run(createHash('sha256').update(fileText, 'utf8').digest('hex').slice(0, 16), saved.id);
  db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('leak', 1, 'cmd_fail', ?, '{}')").run(`redis-cli -a ${DIGITS} ping`);
  db.close();
  writeFileSync(join(dataDir, 'friction-collector-state.json'), JSON.stringify({ sessions: { c1: { recentFailedCmds: [{ command: 'x', errorSummary: `token ${GH}` }] } } }), 'utf8');
  writeFileSync(getPendingSignalsPath(dataDir), `${JSON.stringify({ signalType: 'cmd_fail', target: `sqlcmd -P "${PW}"`, ts: 1 })}\n`, 'utf8');
  const oldBackup = join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), '2026-01-01T00-00-00-000Z');
  mkdirSync(join(oldBackup, 'skills', 'x'), { recursive: true });
  const oldDb = writeV1Db(join(oldBackup, 'plugin-data', 'db', 'evolution.db'));
  oldDb.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target) VALUES ('b1', 1, 'cmd_fail', ?)").run(`docker login -u bob -p ${PW} x`);
  oldDb.close();
  writeFileSync(join(oldBackup, 'skills', 'x', 'SKILL.md'), `调用接口时用 ${GH}\n`, 'utf8');

  const outputs = [];
  const run = (argv) => runEvolutionCli(argv, { dataDir, stdout: (t) => outputs.push(t) });
  assert.equal(await run(['scan-secrets', '--json']), 2);
  const before = JSON.parse(outputs.pop());
  assert.ok(before.database.total >= 1);
  assert.ok(before.memoryFiles.total >= 1);
  assert.ok(before.backups.total >= 2, '扫描范围包含 backups');
  assert.ok(before.hostCaches.total >= 2, '扫描范围包含宿主缓存');
  assert.equal(JSON.stringify(before).includes(GH) || JSON.stringify(before).includes(PW), false, '扫描结果不回显原文');

  assert.equal(await run(['redact-secrets', '--json']), 0);
  const cleaned = JSON.parse(outputs.pop());
  assert.equal(cleaned.ok, true);
  assert.equal(await run(['scan-secrets', '--json']), 0, outputs[outputs.length - 1]);
  outputs.pop();

  assert.equal(readFileSync(saved.filePath, 'utf8').includes('ghp_'), false);
  assert.equal(await run(['reconcile', '--json']), 0);
  const rec = JSON.parse(outputs.pop());
  assert.equal(rec.updated, 0, '清洗后同步了内容哈希，对账不再当作手工修改');
  const wsIndex = getMemoryIndexPath(workspaceHash(ws), dataDir);
  assert.ok(existsSync(wsIndex));
  assert.equal(readFileSync(wsIndex, 'utf8').includes('ghp_'), false, '送达索引按清洗后的内容重建');
  for (const p of [join(oldBackup, 'plugin-data', 'db', 'evolution.db'), join(oldBackup, 'skills', 'x', 'SKILL.md')]) {
    assert.equal(fileContains(p, PW) || fileContains(p, GH), false, `旧备份已清洗：${p}`);
  }
  const homeDb = getHomeEvolutionDbPath({ dataDir });
  assert.equal(fileContains(homeDb, DIGITS) || fileContains(`${homeDb}-wal`, DIGITS), false, '清洗后库文件字节里无残留');
  assert.equal(statSync(getPendingSignalsPath(dataDir)).size, 0, '待归并队列归并后截断');
});

// =============================================================================
// 采集器与送达
// =============================================================================

test('采集器：报错文本先脱敏再截断与归一化，最近失败命令与旧采集状态也脱敏', () => {
  const longToken = 'ghp_' + 'A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t8U9v0';
  const output = `Command exited with code 1\nError: ${'x'.repeat(268)} ${longToken} rejected\nAccessDenied: key ${AKIA} invalid`;
  const entries = [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>发布</USER_REQUEST>', created_at: '2026-12-10T08:00:00Z' },
    { type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm publish' } }], created_at: '2026-12-10T08:00:01Z' },
    { type: 'GENERIC', content: output, created_at: '2026-12-10T08:00:02Z' }
  ];
  const state = { offset: 0, lastMtimeMs: 0, lastSeenMs: 0, workspaceHash: '', pendingToolCalls: [], lastCommand: null, recentFailedCmds: [], editCounts: {}, emittedRepeats: [], evolveChecked: true, evolveExcluded: false, userTurns: 0, lastAssistantSummary: '', openIntent: null };
  const signals = extractTranscriptFrictionSignals(entries, state, { conversationId: 'conv-c', workspaceHash: 'ws-c', now: Date.parse('2026-12-10T08:01:00Z') });
  const fail = signals.find((s) => s.signalType === 'cmd_fail');
  assert.ok(fail, '识别出命令失败');
  const dumped = JSON.stringify([fail, state.recentFailedCmds]);
  assert.equal(/ghp_[A-Za-z0-9]/i.test(dumped), false, '截断后的令牌残片不得入线索与采集状态');
  assert.equal(dumped.toLowerCase().includes(AKIA.toLowerCase()), false, '小写归一化后的密钥不得入线索');

  const legacy = sanitizeSessionState({
    recentFailedCmds: [{ command: `deploy --token ${GH}`, errorSummary: `token ${GH}`, ts: 1 }],
    lastCommand: { command: `curl -u bob:${PW} x`, ts: 1 },
    pendingToolCalls: [{ kind: 'command', command: `sqlcmd -P "${PW}"` }],
    lastAssistantSummary: `用 ${GH} 调用`
  }, 'conv-legacy');
  assert.equal(JSON.stringify(legacy).includes(GH) || JSON.stringify(legacy).includes(PW), false, '读入旧采集状态时脱敏');
});

test('送达预算覆盖每次调用的整段（含读会话状态）；被引用的规则文件合计最多读 2MB', () => {
  const root = makeTempDir('tg-redact-budget-');
  const ws = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const configRoot = join(root, 'config');
  for (const d of [ws, dataDir, configRoot]) mkdirSync(d, { recursive: true });
  const wsHash = workspaceHash(ws);
  const indexPath = getMemoryIndexPathForHook(wsHash, { dataDir });
  mkdirSync(join(indexPath, '..'), { recursive: true });
  const entry = {
    id: 51, scope: 'project_private', stackTag: '', memoryType: 'lesson', category: '', tier: 'T2', pinned: false, title: '发版同步版本号',
    description: '', guidance: '发版时同步更新版本号。', bodyFull: '', howToApply: '发版时', hosts: [], filePath: '', sourceRef: '', sourceType: 'native',
    pathGlobs: [], errorHashes: [], errorCategories: [], commands: [], behaviors: [], keywords: ['发版', '版本号'], lastHitMs: 0, updatedMs: 1
  };
  writeFileSync(indexPath, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, generatedMs: Date.now(), workspaceHash: wsHash, entries: [entry] }), 'utf8');
  const settings = saveSettings({}, { dataDir });
  const payload = { conversationId: 'conv-b', rootConversationId: 'conv-b', workspacePaths: [ws], invocationNum: 0, initialNumSteps: 30, lastUserInput: '准备发版，记得同步版本号' };
  const ctx = { settings, dataDir, now: Date.parse('2026-12-12T06:00:00Z'), agConfigRoot: configRoot };
  // 先让会话完成开局（之后的调用不再计开局补注）
  evaluateMemoryDeliveryPreInvocation({ ...payload, initialNumSteps: 1, lastUserInput: '你好' }, ctx, { nowPerf: () => 0 });
  // 调用一开始到读完会话状态就已经超过 8ms：放弃本次提醒
  let calls = 0;
  const slowStart = evaluateMemoryDeliveryPreInvocation(payload, ctx, { nowPerf: () => (calls++ === 0 ? 0 : 100) });
  assert.deepEqual(slowStart, {}, '预算从调用开始计，覆盖读状态的耗时');
  const normal = evaluateMemoryDeliveryPreInvocation(payload, ctx, { nowPerf: () => 0 });
  assert.match(JSON.stringify(normal), /#51/);

  const refs = [];
  for (let i = 0; i < 24; i += 1) {
    const p = join(root, `ref-${i}.md`);
    writeFileSync(p, 'x'.repeat(512 * 1024), 'utf8');
    refs.push(`@[r${i}](${p.replace(/\\/g, '/')})`);
  }
  writeFileSync(join(configRoot, 'AGENTS.md'), refs.join('\n'), 'utf8');
  const corpus = collectResidentCorpus({ configRoot });
  assert.ok(corpus.referencedBytes <= MAX_REFERENCED_TOTAL_BYTES, `被引用文件合计读取 ${corpus.referencedBytes} 字节`);
  assert.ok(corpus.referencedBytes > 0);
});
