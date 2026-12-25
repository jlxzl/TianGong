import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInboxProposal } from '../src/core/evolution-store.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import { scanDirectorySecrets, redactDirectorySecrets } from '../src/core/secret-scan.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { updateBlueprint } from '../src/core/blueprint.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-document-'));
  const workspaceRoot = join(root, 'repo');
  const dataDir = join(root, 'data');
  const repo = join(workspaceRoot, '.tiangong');
  mkdirSync(repo, { recursive: true });
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ modules: { devServers: { autoEnableCdp: false } } }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { workspaceRoot, repo, dataDir };
}

function approve(ctx, targetKind) {
  const { workspaceRoot, dataDir } = ctx;
  const draftPayload = targetKind === 'memory_shared'
    ? { guidance: '共享正文' } : { pattern: 'sample', message: '检查样本', severity: 'warn' };
  const proposal = createInboxProposal({
    workspaceHash: workspaceHash(workspaceRoot), targetKind, title: '正常提案', rationale: '验证写回', draftPayload
  }, { dataDir });
  assert.ok(proposal.id);
  return applyInboxProposalDecision({ dataDir, proposalId: proposal.id, decision: 'approved', workspaceRoot });
}

for (const [targetKind, name] of [['memory_shared', 'memory.json'], ['hygiene_rule', 'hygiene.json']]) {
  test(name + ' 重复键和数值变化保留原件', (t) => {
    for (const input of ['"serial":1,"\\u0073erial":2', '"serial":9007199254740993']) {
      const ctx = setup(t);
      const path = join(ctx.repo, name);
      const original = '{"version":1,"entries":[],"customRules":[],' + input + '}';
      writeFileSync(path, original);
      const result = approve(ctx, targetKind);
      assert.equal(result.ok, false);
      assert.equal(readFileSync(path, 'utf8'), original);
    }
  });

  test(name + ' 合法业务扩展字段逐值保留', (t) => {
    const ctx = setup(t);
    const path = join(ctx.repo, name);
    const ext = JSON.parse('{"constructor":{"nested":[1,2]},"__proto__":{"example":3}}');
    writeFileSync(path, JSON.stringify({ version: 1, entries: [], customRules: [], ext, ...ext }));
    const result = approve(ctx, targetKind);
    assert.ok(result.ok, result.reason);
    const resultDoc = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(resultDoc.ext, ext);
    for (const [key, value] of Object.entries(ext)) {
      assert.ok(Object.hasOwn(resultDoc, key));
      assert.deepEqual(resultDoc[key], value);
    }
  });
}

test('共享记忆有无法理解的条目时不在批准其他提案时静默丢弃', (t) => {
  const ctx = setup(t);
  const path = join(ctx.repo, 'memory.json');
  const original = JSON.stringify({ version: 1, entries: ['历史字段'] });
  writeFileSync(path, original);
  assert.equal(approve(ctx, 'memory_shared').ok, false);
  assert.equal(readFileSync(path, 'utf8'), original);
});

for (const [name, update, key] of [
  ['swarm-blueprint.json', updateBlueprint, 'blueprint']
]) {
  test(name + ' 锁内拒绝有损 JSON，不能先改写再提示', (t) => {
    const ctx = setup(t);
    const file = join(ctx.repo, name);
    for (const original of ['{"version":1,"serial":9007199254740993}', '{"version":1,"version":2}']) {
      writeFileSync(file, original);
      assert.throws(() => update(file, (state) => ({ [key]: state })));
      assert.equal(readFileSync(file, 'utf8'), original);
    }
  });
}

test('面板导入拒绝有损或含凭据的原始配置，包括会被规范化移除的字段', async (t) => {
  const { dataDir } = setup(t);
  const file = join(dataDir, 'settings.json');
  const original = readFileSync(file);
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({ dataDir, supervisor, portFile: join(dataDir, 'absent-port') });
  try {
    for (const input of [
      { settingsJson: '{"extra":9007199254740993}' },
      { settingsJson: '{"modules":{},"modules":{}}' },
      { settings: { hidden: 'ghp_' + 'q2W4'.repeat(9) } }
    ]) {
      await assert.rejects(bridge.dispatchRpc('panel.importSettings', { confirmOverwrite: true, ...input }));
      assert.deepEqual(readFileSync(file), original);
    }
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
  }
});

test('面板重置不得报告已成功覆盖无法无损读取的配置', async (t) => {
  const { dataDir } = setup(t);
  const file = join(dataDir, 'settings.json');
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({ dataDir, supervisor, portFile: join(dataDir, 'absent-port') });
  try {
    const damaged = '{"modules":';
    writeFileSync(file, damaged);
    await assert.rejects(bridge.dispatchRpc('panel.resetSettings', {}));
    assert.equal(readFileSync(file, 'utf8'), damaged);
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
  }
});

test('同名卫生规则更新保留扩展属性，并可清除已取消的适用文件', (t) => {
  const ctx = setup(t);
  const path = join(ctx.repo, 'hygiene.json');
  const prev = { pattern: 'sample', files: ['*.js'], ext: { note: '保留' } };
  writeFileSync(path, JSON.stringify({ customRules: [prev] }));
  assert.ok(approve(ctx, 'hygiene_rule').ok);
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(doc.customRules.length, 1);
  assert.deepEqual(doc.customRules[0].ext, prev.ext);
  assert.equal(Object.hasOwn(doc.customRules[0], 'files'), false);
});

for (const dir of ['skills', 'backups']) {
  test(dir + ' 随附二进制按字节只读检查，不误报跳项、不自动改写', (t) => {
    const { repo } = setup(t);
    const root = join(repo, dir);
    mkdirSync(root);
    const path = join(root, 'asset.bin');
    const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0, 0xfc]);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0]);
    writeFileSync(path, bytes);
    writeFileSync(join(root, 'second.bin'), header);
    writeFileSync(join(root, 'prefs.ini'), Buffer.from('\ufeff颜色=蓝', 'utf16le'));
    assert.equal(scanDirectorySecrets(repo).clean, true);
    assert.equal(redactDirectorySecrets(repo).ok, true);
    assert.deepEqual(readFileSync(path), bytes);
    const token = 'ghp_' + 'a1b2'.repeat(9);
    for (const encoding of ['ascii', 'utf16le']) {
      const dirty = Buffer.concat([bytes, Buffer.from(' ' + token + ' ', encoding)]);
      writeFileSync(path, dirty);
      const scan = scanDirectorySecrets(repo);
      assert.ok(scan.total > 0);
      assert.equal(scan.clean, false);
      assert.ok(!JSON.stringify(scan).includes(token));
      assert.equal(redactDirectorySecrets(repo).ok, false);
      assert.deepEqual(readFileSync(path), dirty);
    }
    writeFileSync(path, bytes);
    writeFileSync(join(root, 'unknown.txt'), bytes);
    assert.equal(scanDirectorySecrets(repo).clean, false);
  });
}
