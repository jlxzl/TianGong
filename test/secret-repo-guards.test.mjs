/**
 * W1 横向复查 SA-11、12。合成输入只放隔离目录，遇凭据保全用户源，不复制到天工、宿主或备份。
 */
import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LEGACY_REPO_FILE_MOVES, getRepoTiangongPath, migrateRepoTiangongFiles } from '../src/core/repo-tiangong.mjs';
import { parseRepoMemoryFile, syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { getPrivatePolicyPath, savePrivatePolicyOverlay } from '../src/core/project-policy.mjs';
import { loadSettings, resetSettings, saveSettings } from '../src/core/settings.mjs';
import { readTiangongConfig, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { setMigrationSection } from '../src/core/migration-status.mjs';
import { getHostUserRulesPath, requestResidentRuleChange } from '../src/core/resident-rule-link.mjs';
import {
  adoptHostSkill, installSkillFromDraft, migrateLegacySkillDrafts, syncSkillLibrary, previewSkillForHost
} from '../src/core/skill-library.mjs';

const TOKEN = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const PASS = 'Zx8!kLm2Qa';
const BASE = '---\nname: demo\ndescription: 仅用于本地测试\n---\n原文\n';
const SQL = 'sqlcmd -P ' + PASS;
const UNSAFE = JSON.stringify({ note: TOKEN });
const INVALID = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
const DUPLICATE = '{"note":"\\u0067' + TOKEN.slice(1) + '","note":"业务字段"}';

function env(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-sa-repo-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dataDir = join(root, 'plugin');
  const tiangongHome = join(root, 'home');
  const ws = join(root, 'workspace');
  const configRoot = join(root, 'ag');
  for (const dir of [ws, dataDir, tiangongHome, configRoot]) mkdirSync(dir);
  return {
    ws, dataDir, tiangongHome, configRoot, claudeConfigDir: join(root, 'claude'), mode: 'now',
    host: join(configRoot, 'skills', 'demo'), lib: join(tiangongHome, 'skills', 'demo'),
    manifest: join(tiangongHome, 'state', 'skills.json'), backups: join(tiangongHome, 'backups')
  };
}

function put(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
  return path;
}

function cleanTree(root) {
  for (const e of readdirSync(root, { withFileTypes: true, recursive: true })) {
    assert.equal(e.name.includes(TOKEN.slice(4, 12)), false);
    if (!e.isFile()) continue;
    const buf = readFileSync(join(e.parentPath, e.name));
    for (const text of [TOKEN.slice(4, 12), PASS]) {
      assert.equal(buf.includes(text) || buf.includes(Buffer.from(text, 'utf16le')), false);
    }
  }
}

test('SA-11 八类旧仓库文件迁移前检查，不删除相同原件，人工处理后可重试', (t) => {
  const o = env(t);
  const sources = LEGACY_REPO_FILE_MOVES.map(({ legacy }) => {
    const bytes = legacy.endsWith('.json') ? Buffer.from('{"password":"' + PASS + '"}') : Buffer.from(SQL);
    return [put(join(o.ws, '.claude', legacy), bytes), bytes];
  });
  const result = migrateRepoTiangongFiles(o.ws, o);
  assert.equal(result.state, 'partial');
  assert.equal(result.moved.length, 0);
  assert.equal(result.skipped.length, 8);
  for (const [path, bytes] of sources) assert.deepEqual(readFileSync(path), bytes);
  cleanTree(o.tiangongHome);
  cleanTree(join(o.ws, '.tiangong'));
  const [source, content] = sources[0];
  put(getRepoTiangongPath(o.ws, 'memory'), content);
  assert.equal(migrateRepoTiangongFiles(o.ws, o).deduplicated.length, 0);
  assert.deepEqual(readFileSync(source), content);
  put(sources[1][0], '{"version":1}');
  assert.equal(migrateRepoTiangongFiles(o.ws, o).moved.length, 1);
});

test('SA-11 仓库迁移不接管硬链接、含凭据的 UTF-16、重复键、无法往返的 JSON 与坏编码', (t) => {
  const o = env(t);
  const paths = [
    put(join(o.ws, '.claude', 'review-checklist.md'), Buffer.from(SQL, 'utf16le')),
    put(join(o.ws, '.claude', 'tiangong.json'), DUPLICATE),
    put(join(o.ws, '.claude', 'swarm-blueprint.json'), '{"id":9007199254740993,"boardFile":".claude/execution-board.md"}'),
    put(join(o.ws, '.claude', 'hygiene.json'), INVALID)
  ];
  linkSync(put(join(o.ws, 'original'), BASE), join(o.ws, '.claude', 'design-system.md'));
  const result = migrateRepoTiangongFiles(o.ws, o);
  assert.equal(result.skipped.length, 5);
  assert.equal(paths.every((path) => existsSync(path)), true);
  assert.equal(readFileSync(join(o.ws, '.claude', 'design-system.md'), 'utf8'), BASE);
});

test('SA-11 共享经验读入时丢弃命中凭据的锚点与触发器，拒绝链接来源和越界水位', async (t) => {
  const o = env(t);
  const source = JSON.stringify({ version: 1, entries: [{
    title: '共享经验', guidance: '先运行测试', codeAnchors: [{ file: TOKEN }, { file: 'test.mjs' }],
    keywords: ['-P ' + PASS, 'npm test'], triggers: [{ kind: 'keyword', value: TOKEN }]
  }] });
  const parsed = parseRepoMemoryFile(Buffer.from(source));
  assert.deepEqual(parsed.entries[0].codeAnchors.map((a) => a.file), ['test.mjs']);
  assert.deepEqual(parsed.entries[0].keywords, ['npm test']);
  assert.equal(JSON.stringify(parsed).includes(TOKEN), false);
  const memory = getRepoTiangongPath(o.ws, 'memory');
  mkdirSync(dirname(memory));
  linkSync(put(join(o.ws, 'source'), source), memory);
  assert.equal((await syncRepoSharedMemories(o.ws, o)).upsertedCount, 0);
  rmSync(memory);
  put(memory, source);
  const outside = join(o.ws, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(o.dataDir, 'projects'), 'junction');
  await syncRepoSharedMemories(o.ws, o);
  assert.deepEqual(readdirSync(outside), []);
});

for (const kind of ['settings', 'policy']) {
  test('SA-11 ' + kind + ' 新配置、残留凭据、损坏或有损的旧配置和链接拒写', (t) => {
    const o = env(t);
    const global = kind === 'settings';
    const target = global ? join(o.dataDir, 'settings.json') : getPrivatePolicyPath(o.ws, o);
    const write = (name) => global
      ? saveSettings({ modules: { quotaGuard: { modelRouting: { readOnlySubagentTypes: [name] } } } }, o)
      : savePrivatePolicyOverlay(o.ws, { overrides: { 'modelRouting.readOnlySubagentTypes': [name] } }, o);
    write('audit');
    const original = readFileSync(target);
    assert.throws(() => write(TOKEN), (e) => !e.message.includes(TOKEN) && /凭据/.test(e.message));
    assert.deepEqual(readFileSync(target), original);
    for (const value of [UNSAFE, DUPLICATE, INVALID, '{"id":9007199254740993}', '{"id":', '[]']) {
      put(target, value);
      assert.throws(() => write('agent'));
      assert.deepEqual(readFileSync(target), Buffer.from(value));
    }
    rmSync(target);
    linkSync(put(join(o.ws, 'original'), original), target);
    assert.throws(() => write('agent'));
    assert.deepEqual(readFileSync(target), original);
  });
}

test('SA-11 config.json 重复键、数值变形、旧凭据禁止覆盖，备份不能含凭据', (t) => {
  const o = env(t);
  for (const bytes of [DUPLICATE, '{"id":9007199254740993}', UNSAFE]) {
    const path = put(join(o.tiangongHome, 'config.json'), bytes);
    assert.equal(readTiangongConfig(o.tiangongHome).ok, false);
    assert.equal(updateTiangongConfig({ note: '普通文本' }, o.tiangongHome).ok, false);
    assert.equal(readFileSync(path, 'utf8'), bytes);
  }
  assert.equal(existsSync(o.backups), false);
});

test('SA-11 旧设置中含凭据的角色不参与调度，保留其他显式开关及旧原件', (t) => {
  const o = env(t);
  const path = put(join(o.dataDir, 'settings.json'), JSON.stringify({ modules: {
    devServers: { autoEnableCdp: false },
    quotaGuard: { modelRouting: { readOnlySubagentTypes: [TOKEN, 'review'] } }
  } }));
  const settings = loadSettings(o);
  assert.deepEqual(settings.modules.quotaGuard.modelRouting.readOnlySubagentTypes, ['review']);
  assert.equal(settings.modules.devServers.autoEnableCdp, false);
  assert.throws(() => resetSettings({ ...o, strict: true }));
  assert.equal(readFileSync(path, 'utf8').includes(TOKEN), true);
  put(path, '{invalid');
  assert.throws(() => resetSettings({ ...o, strict: true }));
  assert.equal(readFileSync(path, 'utf8'), '{invalid');
});

test('SA-11 配置锁内有人手改，天工保留新字节且不覆盖原件', (t) => {
  const { tiangongHome } = env(t);
  const path = put(join(tiangongHome, 'config.json'), '{"original":true}');
  const edited = '{ "original": true }\n';
  const result = updateTiangongConfig(() => {
    put(path, edited);
    return { note: '普通配置' };
  }, tiangongHome);
  assert.equal(result.ok, false);
  assert.equal(readFileSync(path, 'utf8'), edited);
});

test('SA-12 迁移状态损坏含凭据、旧配置污染与新输入均不复制，未污染的损坏状态仍按字节备份', (t) => {
  const o = env(t);
  const update = (v = '正常') => setMigrationSection('product', { note: v }, o.tiangongHome);
  assert.equal(update(TOKEN), null);
  for (const raw of [UNSAFE, DUPLICATE, Buffer.from(SQL, 'utf16le'), '{' + TOKEN]) {
    const f = put(join(o.tiangongHome, 'state', 'migration.json'), raw);
    assert.equal(update(), null);
    assert.deepEqual(readFileSync(f), Buffer.from(raw));
  }
  assert.equal(existsSync(o.backups), false);
  put(join(o.tiangongHome, 'state', 'migration.json'), '{原始损坏');
  assert.equal(update().product.note, '正常');
  const [stamp] = readdirSync(o.backups);
  assert.equal(readFileSync(join(o.backups, stamp, 'state', 'migration.json'), 'utf8'), '{原始损坏');
});

test('SA-12 常驻规则写入前检查原文及连接状态，拒写不产生引用或副本', (t) => {
  const o = env(t);
  const file = put(getHostUserRulesPath(o), SQL);
  assert.equal(requestResidentRuleChange('connect', o).ok, false);
  assert.equal(readFileSync(file, 'utf8'), SQL);
  put(file, BASE);
  const state = put(join(o.tiangongHome, 'state', 'resident-rules.json'), UNSAFE);
  assert.equal(requestResidentRuleChange('connect', o).ok, false);
  assert.equal(readFileSync(state, 'utf8'), UNSAFE);
  assert.equal(readFileSync(file, 'utf8'), BASE);
});

for (const [rel, value] of [
  ['SKILL.md', BASE + SQL], ['extra.ini', 'password=' + PASS], ['extra.conf', Buffer.from(SQL, 'utf16le')],
  ['odd.bin', Buffer.concat([Buffer.of(0xff), Buffer.from(SQL, 'utf16le')])],
  ['.hidden', UNSAFE], ['ref/x.json', DUPLICATE], ['dir/' + TOKEN + '.txt', BASE]
]) {
  test('SA-12 技能收归整树先查 ' + rel.split('/')[0] + '，保留来源且无临时、备份副本', (t) => {
    const o = env(t);
    put(join(o.host, 'SKILL.md'), BASE);
    const path = put(join(o.host, rel), value);
    const result = adoptHostSkill({ name: 'demo', hosts: ['antigravity'] }, o);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    assert.deepEqual(readFileSync(path), Buffer.from(value));
    assert.equal(existsSync(o.backups), false);
    assert.equal(existsSync(o.lib), false);
    cleanTree(o.tiangongHome);
  });
}

test('SA-12 草案正文、名称、描述和来源不夹带凭据，旧技能含敏感附件时不覆盖不备份', (t) => {
  const o = env(t);
  for (const patch of [{ content: SQL }, { name: TOKEN }, { description: TOKEN }, { workspaceHash: TOKEN }]) {
    const result = installSkillFromDraft({ name: 'demo', content: '草案', ...patch }, o);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  }
  cleanTree(o.tiangongHome);
  const path = put(join(o.lib, 'SKILL.md'), BASE);
  put(join(o.lib, 'extra.conf'), TOKEN);
  assert.equal(installSkillFromDraft({ name: 'demo', content: '新版' }, o).ok, false);
  assert.equal(readFileSync(path, 'utf8'), BASE);
  assert.equal(existsSync(o.backups), false);
});

test('SA-12 旧版草案移出前检查整树，未选中的附件有凭据时不动任何原件', (t) => {
  const o = env(t);
  const draftsDir = join(o.dataDir, 'evolution-drafts');
  const draft = put(join(draftsDir, 'global-demo.md'), BASE);
  const extra = put(join(draftsDir, 'extra.ini'), SQL);
  assert.equal(migrateLegacySkillDrafts({ ...o, draftsDir }).failed, 1);
  assert.equal(readFileSync(draft, 'utf8'), BASE);
  assert.equal(readFileSync(extra, 'utf8'), SQL);
  assert.equal(existsSync(o.lib), false);
  cleanTree(o.tiangongHome);
});

test('SA-12 生成时复核覆盖层、附件和原件，保留上次安全副本和清单', (t) => {
  const o = env(t);
  put(join(o.lib, 'SKILL.md'), BASE);
  assert.equal(syncSkillLibrary(o).written, 1);
  const before = readFileSync(join(o.host, 'SKILL.md'));
  for (const rel of ['hosts/antigravity.md', 'src/file.unknown']) {
    const path = put(join(o.lib, rel), SQL);
    assert.equal(syncSkillLibrary(o).written, 0);
    assert.deepEqual(readFileSync(join(o.host, 'SKILL.md')), before);
    assert.equal(previewSkillForHost({ name: 'demo', host: 'antigravity' }, o).ok, false);
    rmSync(path);
  }
  put(join(o.host, 'notes'), SQL);
  assert.equal(syncSkillLibrary({ ...o, force: ['demo'] }).written, 0);
  assert.equal(readFileSync(join(o.host, 'notes'), 'utf8'), SQL);
  assert.equal(existsSync(o.backups), false);
  put(o.manifest, UNSAFE);
  assert.equal(syncSkillLibrary(o).ok, false);
  assert.equal(readFileSync(o.manifest, 'utf8'), UNSAFE);
});

test('SA-12 合规技能附件含二进制与 UTF-16 时，收归、生成、备份保留原字节', (t) => {
  const o = env(t);
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0, 0xfc]);
  const ini = Buffer.from('\uFEFF主题=明亮', 'utf16le');
  put(join(o.host, 'SKILL.md'), BASE);
  put(join(o.host, 'data.bin'), binary);
  put(join(o.host, 'extra.ini'), ini);
  const adopted = adoptHostSkill({ name: 'demo', hosts: ['antigravity'] }, o);
  assert.equal(adopted.ok, true);
  put(join(o.lib, 'SKILL.md'), BASE + '\n增加正文');
  assert.equal(syncSkillLibrary(o).written, 1);
  for (const dir of [o.lib, o.host, adopted.backups[0].path]) {
    assert.deepEqual(readFileSync(join(dir, 'data.bin')), binary);
    assert.deepEqual(readFileSync(join(dir, 'extra.ini')), ini);
  }
});
