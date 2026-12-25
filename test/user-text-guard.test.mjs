/** 仓库文件写入只增补目标条目，不把原字节当作有损 UTF-8 重写。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyInboxProposalDecision, validateProposalInput } from '../src/core/evolution-engine.mjs';
import { createInboxProposal, listInboxProposals, listProjectMemories } from '../src/core/evolution-store.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { addProjectClaudeMdReference, CLAUDE_MD_REFERENCE_LINE, inspectProjectClaudeMd } from '../src/core/project-rule-hints.mjs';
import { parseRepoMemoryFile, syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { appendGitInfoExclude, migrateRepoTiangongFiles, reconcileRepoMigrationRecords } from '../src/core/repo-tiangong.mjs';
import { encodeText } from '../src/core/text-file-encoding.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { saveServerGroups } from '../src/modules/dev-servers/config.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-text-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  const dataDir = join(dir, 'data');
  const opts = { appDataDir: join(dir, 'ag'), configRoot: join(dir, 'config'), tiangongHome: join(dir, 'tg'), dataDir };
  mkdirSync(join(root, '.tiangong'), { recursive: true });
  mkdirSync(join(root, '.agents'));
  writeFileSync(join(root, 'CLAUDE.md'), '# 项目约定\n');
  function approve(targetKind, draftPayload) {
    const p = createInboxProposal({ targetKind, workspaceHash: '', title: '测试提案', rationale: '测试', evidence: {}, draftPayload }, { dataDir });
    assert.ok(p.id);
    return applyInboxProposalDecision({ dataDir, proposalId: p.id, decision: 'approved', workspaceRoot: root, skipIfLocked: false });
  }
  return { root, dataDir, dir, opts, approve, agents: join(root, '.agents', 'AGENTS.md'), checklist: join(root, '.tiangong', 'review-checklist.md') };
}

const gbk = (s) => encodeText(s, 'gbk');
const original = (s, encoding, bom) => Buffer.concat([Buffer.from(bom, 'hex'), encodeText(s, encoding)]);
const entry = { heading: 'Review', item: '确认返回值' };
const invalid = Buffer.from('fffe002131', 'hex');

for (const [encoding, bom] of [['gbk', ''], ['utf16le', 'fffe'], ['utf16be', 'feff'], ['utf8', 'efbbbf']]) {
  test(`SB-05 清单按原编码插入，保留 ${encoding} 的 BOM、空行、行尾与既有分节`, (t) => {
    const { checklist, approve } = setup(t);
    const before = original('# 清单\r\n\r\n## Review\r\n\r\n- 原文\r\n', encoding, bom);
    const after = encodeText('\r\n## 测试\n- 无结尾换行', encoding);
    writeFileSync(checklist, Buffer.concat([before, after]));
    const result = approve('checklist_item', entry);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(readFileSync(checklist), Buffer.concat([before, encodeText('- 确认返回值\r\n', encoding), after]));
  });

  test(`SB-06 项目规则仅追加同编码引用，${encoding} 下再次检测不重复写`, (t) => {
    const { agents, root, opts } = setup(t);
    const before = original('# 项目规则\r\n- 中文说明', encoding, bom);
    writeFileSync(agents, before);
    const r = addProjectClaudeMdReference(root, opts);
    assert.equal(r.ok, true, r.message);
    const expected = Buffer.concat([before, encodeText(`\r\n${CLAUDE_MD_REFERENCE_LINE}\r\n`, encoding)]);
    assert.deepEqual(readFileSync(agents), expected);
    assert.equal(inspectProjectClaudeMd(root, opts).referenced, true);
    assert.equal(addProjectClaudeMdReference(root, opts).alreadyReferenced, true);
    assert.deepEqual(readFileSync(agents), expected);
  });
}

test('SB-05 清单新增章节时原有空行和 CRLF 原样保留', (t) => {
  const { checklist, approve } = setup(t);
  const before = '# 清单\r\n- 保留\r\n\r\n\r\n';
  writeFileSync(checklist, gbk(before));
  assert.equal(approve('checklist_item', entry).ok, true);
  assert.deepEqual(readFileSync(checklist), gbk(before + '## Review\r\n\r\n- 确认返回值\r\n'));
});

test('SB-05 审查清单是硬链接时保持原有链接关系', (t) => {
  const { dir, checklist, approve } = setup(t);
  const outside = join(dir, 'outside.md');
  writeFileSync(outside, '# 清单\n');
  linkSync(outside, checklist);
  assert.equal(approve('checklist_item', entry).ok, false);
  assert.equal(lstatSync(checklist).nlink, 2);
  assert.equal(readFileSync(outside, 'utf8'), '# 清单\n');
});

for (const [name, buf, item] of [
  ['原文件无法解码', invalid, '测试'],
  ['GBK 无法表示新增字符', gbk('## Review\n- 原文\n'), '测试𠀀']
]) {
  test(`SB-05 ${name}时不批准、不改原文件`, (t) => {
    const { checklist, dataDir, approve } = setup(t);
    writeFileSync(checklist, buf);
    const res = approve('checklist_item', { ...entry, item });
    assert.equal(res.reason, 'invalid_encoding');
    assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 1);
    assert.deepEqual(readFileSync(checklist), buf);
  });
}

test('SB-06 非法编码的项目规则不改写', (t) => {
  const { agents, root, opts } = setup(t);
  writeFileSync(agents, invalid);
  assert.equal(addProjectClaudeMdReference(root, opts).code, 'RULES_ENCODING_UNSUPPORTED');
  assert.deepEqual(readFileSync(agents), invalid);
});

for (const dangling of [false, true]) {
  test(`SB-06 仓库内项目规则${dangling ? '悬空' : ''}链接保留，引用写在最终目标`, (t) => {
    const { agents, root, opts } = setup(t);
    const target = join(root, '.agents', 'shared.md');
    if (!dangling) writeFileSync(target, '# 原有规则\n');
    symlinkSync(target, agents, 'file');
    const res = addProjectClaudeMdReference(root, opts);
    assert.equal(res.ok, true, res.message);
    assert.equal(lstatSync(agents).isSymbolicLink(), true);
    assert.equal(readFileSync(target, 'utf8'), (dangling ? '' : '# 原有规则\n') + CLAUDE_MD_REFERENCE_LINE + '\n');
    assert.equal(addProjectClaudeMdReference(root, opts).alreadyReferenced, true);
  });
}

for (const kind of ['出仓链接', '指向引用源', '硬链接']) {
  test(`SB-06 项目规则是${kind}时不动链接和原文`, (t) => {
    const { agents, root, dir, opts } = setup(t);
    const target = kind === '指向引用源' ? join(root, 'CLAUDE.md') : join(dir, 'outside.md');
    writeFileSync(target, '# 原文\n');
    if (kind === '硬链接') linkSync(target, agents);
    else symlinkSync(target, agents, 'file');
    const r = addProjectClaudeMdReference(root, opts);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'RULES_LINK_UNSUPPORTED');
    assert.equal(readFileSync(target, 'utf8'), '# 原文\n');
    assert.equal(readFileSync(agents, 'utf8'), '# 原文\n');
  });
}

test('SB-06 项目规则的父目录是联接时不写出仓库', (t) => {
  const { agents, dir, root, opts } = setup(t);
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  rmSync(join(root, '.agents'), { recursive: true });
  symlinkSync(outside, join(root, '.agents'), 'junction');
  assert.equal(addProjectClaudeMdReference(root, opts).code, 'RULES_LINK_UNSUPPORTED');
  assert.equal(existsSync(agents), false);
});

test('SB-09 UTF-16 的 Git 排除文件保留原字节，记录未忽略项，改存 UTF-8 后补写并清除错误', (t) => {
  const { root, opts } = setup(t);
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, '.gitignore'), '.claude/execution-board.md\n');
  mkdirSync(join(root, '.claude'));
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# 任务\n');
  const file = join(root, '.git', 'info', 'exclude');
  const before = original('# 用户的排除\r\n*.log\r\n', 'utf16le', 'fffe');
  writeFileSync(file, before);
  const first = migrateRepoTiangongFiles(root, opts);
  assert.deepEqual(first.excludePending, ['.tiangong/execution-board.md']);
  const status = () => readMigrationStatus(opts.tiangongHome).repos[workspaceHash(root)];
  assert.equal(status().excludeError, 'EXCLUDE_NOT_UTF8');
  assert.deepEqual(readFileSync(file), before);
  writeFileSync(file, '\uFEFF# 用户的排除\r\n*.log\r\n');
  reconcileRepoMigrationRecords(opts.tiangongHome);
  assert.equal(status().excludeError, undefined);
  assert.equal(status().excludePending, undefined);
  assert.match(readFileSync(file, 'utf8'), /\r\n\/\.tiangong\/execution-board\.md\r\n$/);
});

test('SB-09 排除文件为其他编码、含 NUL 或链接时不盲目追加', (t) => {
  const { root, dir } = setup(t);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const file = join(root, '.git', 'info', 'exclude');
  for (const before of [gbk('# 规则\n'), Buffer.from('x\0y')]) {
    writeFileSync(file, before);
    assert.equal(appendGitInfoExclude(root, ['foo']).code, 'EXCLUDE_NOT_UTF8');
    assert.deepEqual(readFileSync(file), before);
  }
  rmSync(file);
  const target = join(dir, 'keep');
  writeFileSync(target, 'keep');
  symlinkSync(target, file, 'file');
  assert.equal(appendGitInfoExclude(root, ['foo']).ok, false);
  assert.equal(readFileSync(target, 'utf8'), 'keep');
});

test('SB-09 项目引用写入成功但排除文件编码不合法时明确提示手工处理', (t) => {
  const { root, opts } = setup(t);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const file = join(root, '.git', 'info', 'exclude');
  writeFileSync(file, invalid);
  const r = addProjectClaudeMdReference(root, opts);
  assert.equal(r.excludeFailed, true);
  assert.match(r.excludeMessage, /不是 UTF-8/);
  assert.deepEqual(readFileSync(file), invalid);
});

test('SB-09 缓存的排除路径不能把待补条目写到任意位置', (t) => {
  const { root, dir } = setup(t);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const outside = join(dir, 'keep.md');
  writeFileSync(outside, '保留原文');
  appendGitInfoExclude(root, ['foo'], '排除', { excludePath: outside, isRepo: true });
  assert.equal(readFileSync(outside, 'utf8'), '保留原文');
});

const memoryBytes = gbk(JSON.stringify({ version: 1, entries: [{ title: '已有条目', guidance: '中文说明不要改', category: 'lesson' }] }));

test('SB-12 GBK 的共享记忆文件不覆盖、不批准、不写入库', (t) => {
  const { root, dataDir, approve } = setup(t);
  const file = join(root, '.tiangong', 'memory.json');
  writeFileSync(file, memoryBytes);
  const result = approve('memory_shared', { title: '新经验', guidance: '保存前先检查', category: 'lesson' });
  assert.equal(result.reason, 'invalid_encoding');
  assert.deepEqual(readFileSync(file), memoryBytes);
  assert.equal(listInboxProposals({ dataDir, status: 'pending' }).length, 1);
  assert.deepEqual(listProjectMemories({ dataDir }), []);
});

test('SB-12 GBK 共享记忆跳过同步，不推进水位', async (t) => {
  const { root, dataDir } = setup(t);
  writeFileSync(join(root, '.tiangong', 'memory.json'), memoryBytes);
  const result = await syncRepoSharedMemories(root, { dataDir });
  assert.equal(result.upsertedCount, 0);
  assert.match(result.errors.join(), /invalid_encoding/);
  assert.equal(parseRepoMemoryFile(memoryBytes).reason, 'invalid_encoding');
  assert.equal(existsSync(join(dataDir, 'projects', result.workspaceHash, 'repo-memory-sync.json')), false);
  assert.deepEqual(listProjectMemories({ dataDir }), []);
});

test('SB-12 卫生规则也拒绝损坏非 UTF-8 JSON', (t) => {
  const { root, approve } = setup(t);
  const file = join(root, '.tiangong', 'hygiene.json');
  const bytes = gbk('{"customRules":[],"说明":"原文"}');
  writeFileSync(file, bytes);
  assert.equal(approve('hygiene_rule', { pattern: 'demo', message: '示例', severity: 'warn' }).reason, 'invalid_encoding');
  assert.deepEqual(readFileSync(file), bytes);
});

test('SB-12 开发服务配置不覆盖非 UTF-8 JSON', (t) => {
  const { root, dataDir } = setup(t);
  const bytes = gbk('{"configurations":[],"说明":"原文"}');
  const launch = join(root, '.tiangong', 'launch.json');
  writeFileSync(launch, bytes);
  assert.throws(() => saveServerGroups(root, 'launch.json', { demo: ['web'] }, { dataDir }), /UTF-8/);
  assert.deepEqual(readFileSync(launch), bytes);
});

test('SB-12 开发服务配置不得经 .tiangong 联接覆盖仓库外的用户文件', (t) => {
  const { root, dir, dataDir } = setup(t);
  const outside = join(dir, 'shared');
  mkdirSync(outside);
  const path = join(outside, 'launch.json');
  writeFileSync(path, '{}');
  rmSync(join(root, '.tiangong'), { recursive: true });
  symlinkSync(outside, join(root, '.tiangong'), 'junction');
  assert.throws(() => saveServerGroups(root, 'launch.json', { demo: ['web'] }, { dataDir }), /链接/);
  assert.equal(readFileSync(path, 'utf8'), '{}');
});

test('SB-12 更新开发服务配置保留 UTF-8 BOM 与 CRLF', (t) => {
  const { root, dataDir } = setup(t);
  const file = join(root, '.tiangong', 'launch.json');
  writeFileSync(file, '\uFEFF{\r\n  "configurations": []\r\n}\r\n');
  saveServerGroups(root, 'launch.json', { demo: ['web'] }, { dataDir });
  const updated = readFileSync(file, 'utf8');
  assert.equal(updated[0], '\uFEFF');
  assert.doesNotMatch(updated.replaceAll('\r\n', ''), /\n/);
  assert.deepEqual(JSON.parse(updated.slice(1)).groups.demo, ['web']);
});

test('SB-12 仓库迁移不按替换字符重写非 UTF-8 蓝图状态', (t) => {
  const { root, opts } = setup(t);
  mkdirSync(join(root, '.claude'));
  const bytes = gbk('{"boardFile":".claude/execution-board.md","说明":"原文"}');
  writeFileSync(join(root, '.claude', 'swarm-blueprint.json'), bytes);
  migrateRepoTiangongFiles(root, opts);
  assert.deepEqual(readFileSync(join(root, '.tiangong', 'swarm-blueprint.json')), bytes);
});

test('SB-12 迁移已有悬空链接或链接到相同内容时都不替换链接、不删除迁移源', (t) => {
  const { root, dir, opts } = setup(t);
  mkdirSync(join(root, '.claude'));
  const outside = join(dir, 'outside.md');
  writeFileSync(outside, '相同内容');
  for (const name of ['execution-board.md', 'review-checklist.md']) {
    writeFileSync(join(root, '.claude', name), '相同内容');
    symlinkSync(name === 'execution-board.md' ? outside : join(dir, 'absent'), join(root, '.tiangong', name), 'file');
  }
  const res = migrateRepoTiangongFiles(root, opts);
  assert.equal(res.skipped.length, 2);
  for (const name of ['execution-board.md', 'review-checklist.md']) {
    assert.equal(readFileSync(join(root, '.claude', name), 'utf8'), '相同内容');
    assert.equal(lstatSync(join(root, '.tiangong', name)).isSymbolicLink(), true);
  }
});

test('触发器 evidence.from 跨过 40 字截断点时不保留令牌残片', () => {
  const from = '来源'.repeat(12) + ' ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
  const checked = validateProposalInput({
    targetKind: 'memory_update', title: '修订触发器', rationale: '补关键词',
    draftPayload: { memoryId: 1, action: 'update', reason: '修订', patch: { triggers: [{ kind: 'keyword', value: '测试', evidence: { from } }] } }
  });
  assert.equal(checked.ok, true, checked.reason);
  const evidence = checked.value.draftPayload.patch.triggers[0].evidence;
  assert.doesNotMatch(evidence.from, /ghp_|Q7w3/);
  assert.ok(evidence.from.startsWith('来源') && evidence.from.length <= 40);
});
