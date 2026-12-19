import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import { listInboxProposals } from '../src/core/evolution-store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-report-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'repo');
  const runDir = join(getEvolveRunsRoot({ dataDir }), 'test-round');
  for (const dir of [dataDir, workspace, runDir]) mkdirSync(dir, { recursive: true });
  const file = join(workspace, 'proposals.json');
  const proposal = { title: '复核构建', targetKind: 'memory_private', draftPayload: { guidance: '提交前检查构建' } };
  async function cli(...args) {
    let text = '';
    const code = await runEvolutionCli([...args, '--data-dir', dataDir, '--json'], {
      stdout: chunk => { text += chunk; }
    });
    return { code, result: JSON.parse(text) };
  }
  return { dataDir, workspace, file, proposal, runDir, cli };
}

test('具名回合不能漏传 --run-id 后退回旧入口，普通对象与数组仍可使用', async t => {
  const { dataDir, workspace, file, proposal, cli } = fixture(t);
  const submit = () => cli('import-proposals', '--workspace', workspace, '--file', file);
  for (const extra of [{ runId: 1 }, { decisions: [] }, { runId: 1, decisions: [] }]) {
    writeFileSync(file, JSON.stringify({ ...extra, proposals: [proposal] }));
    assert.equal((await submit()).code, 1);
    assert.equal(listInboxProposals({ dataDir }).length, 0);
  }
  writeFileSync(file, JSON.stringify([{ ...proposal, evidence: { source: 'evolve_report', runId: 1 } }]));
  assert.equal((await submit()).code, 1);
  assert.equal(listInboxProposals({ dataDir }).length, 0);
  writeFileSync(file, JSON.stringify({ proposals: [proposal] }));
  assert.equal((await submit()).result.accepted, 1);
  writeFileSync(file, JSON.stringify([proposal]));
  assert.equal((await submit()).result.deduplicated, 1);
});

test('旧入口不接受专用回合的提案文件、硬链接、编码损坏或重复键', async t => {
  const { dataDir, workspace, file, proposal, runDir, cli } = fixture(t);
  const submit = path => cli('import-proposals', '--workspace', workspace, '--file', path);
  const namedFile = join(runDir, 'proposals.json');
  writeFileSync(namedFile, JSON.stringify([proposal]));
  assert.equal((await submit(namedFile)).code, 1);
  const copy = join(workspace, 'copy.json');
  linkSync(namedFile, copy);
  assert.equal((await submit(copy)).code, 1);
  const good = JSON.stringify(proposal);
  writeFileSync(file, '[{"title":"旧值",' + good.slice(1) + ']');
  assert.equal((await submit(file)).code, 1);
  writeFileSync(file, Buffer.concat([Buffer.from('[{"rationale":"'), Buffer.from([0xff]), Buffer.from('",' + good.slice(1) + ']')]));
  assert.equal((await submit(file)).code, 1);
  assert.equal(listInboxProposals({ dataDir }).length, 0);
});
