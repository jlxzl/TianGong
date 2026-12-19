import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { collectBlueprintReceipts, evaluateSliceEvidence, evaluateBlueprintEvidence } from '../src/core/blueprint-evidence.mjs';
import { matchPathToScopes } from '../src/core/blueprint.mjs';
import { captureBlueprintSnapshot, captureScopedBlueprintSnapshot } from '../src/core/blueprint-snapshot.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = hash('snapshot');
const numbered = text => text.replace(/\n$/, '').split('\n').map((s, i) => `${i + 1}: ${s}`).join('\n');
const show = text => `Showing lines 1-${text.split('\n').length} of ${text.split('\n').length}\n${text}`;
// 真实回执结构：分段可能停在行号中间、空格或 CR 上，不能 trim；偏移按 UTF-8 字节计算。
function pages(Path, text, cut) {
  const total = text.split('\n').length, size = Buffer.byteLength(text), offset = Buffer.byteLength(text.slice(0, cut));
  const part = (a, b) => `Partial read (lines 1-${total} of ${total}). Showing bytes ${a}-${b} of ${size} in this line range`;
  return [
    ['read_file', { Path }, `${part(0, offset)}, truncated at the ${offset}-byte limit. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=${offset}.\n${text.slice(0, cut)}`],
    ['read_file', { Path, StartLine: 1, EndLine: total, ByteOffset: offset }, `${part(offset, size)}.\n${text.slice(cut)}`]
  ];
}
function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'tg-pages-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const ws = join(tmp, 'work'), dir = join(tmp, 'brain', 'reviewer', '.system_generated');
  mkdirSync(ws); mkdirSync(join(dir, 'steps', '62'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', ws, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
  git('init', '-q');
  const old = 'deleted.cs', live = 'current.cs', path = join(ws, live);
  writeFileSync(join(ws, old), 'old data\n'.repeat(1400));
  git('add', '--', old); git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
  const baseHead = git('rev-parse', 'HEAD').trim();
  rmSync(join(ws, old));
  const source = '第一行数据\r\n' + 'x'.repeat(46057) + ' 后续内容\r\n末行\r\n';
  writeFileSync(path, source);
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--', old];
  const full = `Command exited with code 0.\n\nCommand output:\n${git(...args)}`;
  const output = join(dir, 'steps', '62', 'output.txt'); writeFileSync(output, full);
  const size = Buffer.byteLength(full), side = 4948;
  const preview = `The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(output).href}.\n\nHere is a preview with the middle of the output truncated:\n${full.slice(0,side)}\n<truncated ${size - 2 * side} of ${size} bytes from the middle of the output>\n${full.slice(-side)}`;
  const request = ['run_command', { CommandLine: `git ${args.join(' ')}`, Cwd: ws }, preview];
  const read = ['read_file', { Path: output }, show(numbered(full))];
  const reads = pages(path, numbered(source), 46070);
  const post = ['post_message', { text: `TG-REVIEW ${digest} PASS 0/0/0\n逐项核对删除和现存文件，无遗漏。` }, 'Posted.'];
  function evaluate(calls, check = evaluateSliceEvidence, snapshot = { ok: true, files: [live, old], deletedFiles: [old], digest, baseHead }) {
    const entries = calls.flatMap(([name, args, content, patch], i) => {
      const step = 62 + i * 2;
      return [{ type: 'PLANNER_RESPONSE', step_index: step - 1, created_at: new Date(step * 1000).toISOString(), tool_calls: [{ name, args }] },
        { type: 'GENERIC', step_index: step, status: 'DONE', created_at: new Date(step * 1000 + 100).toISOString(), content,
          ...(name === 'run_command' ? { exit_code: 0 } : {}), ...patch }];
    });
    const receipts = collectBlueprintReceipts(entries, ws, { memberDir: dir });
    assert.ok(!JSON.stringify(receipts).includes('old data'), '原始补丁不得泄漏到回执');
    assert.equal(receipts.find(r => r.name === 'run_command')?.passed, false, '不得把截断命令当成机检通过');
    const slice = { id: 'S', owner: 'eng', tier: 'L1', writeScopes: ['*.cs'] };
    const writer = collectBlueprintReceipts([{ type: 'PLANNER_RESPONSE', created_at: new Date(3000).toISOString(),
      tool_calls: [{ name: 'run_command', args: { CommandLine: `git rm -- ${old}`, Cwd: ws } }] },
      { type: 'GENERIC', created_at: new Date(4000).toISOString(), status: 'DONE', content: 'Command exited with code 0.' }], ws);
    const member = (name, actions, tools) => ({ name, id: hash(name), idle: true, parent: 'root', models: ['core'], first: 61000, receipts: actions, tools });
    return check({ stage: 'review', root: 'root', workspaceRoot: ws, roles: { l1Core: 'core', codeReviewer: 'core' },
      snapshot: { ...snapshot, frozenAt: 1 }, checkpoint: { digest: snapshot.digest, at: 5000 }, slice,
      phase: { stages: { build: { waves: [{ slices: [slice] }] }, review: {}, verify: {}, land: {} } }, match: matchPathToScopes,
      members: [member('eng', [...writer, { name: 'edit_file', passed: true, at: 4000, path: live }], ['edit_file','run_command']),
        member('reviewer', receipts, calls.map(c => c[0]))] });
  }
  return { evaluate, request, read, reads, post, path, output, full, git, ws, old, baseHead };
}

for (const [name, capture, check] of [
  ['切片', captureScopedBlueprintSnapshot, evaluateSliceEvidence],
  ['阶段', captureBlueprintSnapshot, evaluateBlueprintEvidence]
]) test(`${name}删除补丁按冻结基线重放，暂存和提交不使原审查失效`, t => {
  const { evaluate, request, read, reads, post, git, ws, old, baseHead } = fixture(t);
  const take = () => capture(ws, { baseHead, scopes: ['*.cs'], match: matchPathToScopes });
  const first = take();
  assert.ok(first.ok, first.reason);
  const verdict = [post[0], { text: post[1].text.replace(digest, first.digest) }, post[2]];
  const calls = [request, ...reads, read, verdict];
  const replay = snapshot => {
    assert.ok(snapshot.ok, snapshot.reason);
    assert.equal(snapshot.digest, first.digest);
    assert.deepEqual(snapshot.deletedFiles, [old]);
    const result = evaluate(calls, check, snapshot);
    assert.ok(result.ok, result.message);
  };
  replay(first);
  git('add', '--', old);
  replay(take());
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'delete');
  assert.equal(git('diff', 'HEAD', '--', old), '');
  const committed = take();
  assert.notEqual(committed.head, baseHead);
  replay(committed);
  assert.equal(committed.baseHead, baseHead);
  for (const wrong of [committed.head, 'HEAD', 'HEAD~1', '--cached', '(initial)']) {
    assert.equal(evaluate(calls, check, { ...committed, baseHead: wrong }).ok, false, wrong);
  }
  writeFileSync(join(ws, old), 'restored\n');
  assert.equal(evaluate(calls, check, committed).ok, false, '重新出现的文件不能沿用原删除补丁');
});

test('真实形态：同成员截断补丁读回和 UTF-8 字节续读可共同证明切片与阶段复核', t => {
  const { evaluate, request, read, reads, post, output, full } = fixture(t);
  for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    for (const outputReads of [[read], pages(output, numbered(full), 4100)]) {
      const result = evaluate([request, ...reads, ...outputReads, post], check);
      assert.ok(result.ok, result.message);
    }
  }
  assert.equal(readFileSync(output, 'utf8'), full);
});

test('缺尾页、错偏移、行块错配、内容漂移或签发后续读不能补齐文件，缺口可定位', t => {
  const { evaluate, request, read, reads: [first, next], post, path } = fixture(t);
  const check = (...pages) => {
    const result = evaluate([request, read, ...pages]);
    assert.equal(result.ok, false); assert.deepEqual(result.missingReview, ['current.cs']);
    assert.match(result.message, /current\.cs/); assert.match(result.message, /字节|ByteOffset/);
  };
  check(first, post); check(next, post); check(first, post, next);
  check(first, [...next, { step_index: 71, created_at: new Date(70000).toISOString() }], post);
  check(first, [next[0], next[1], next[2].replace('46080-', '46081-')], post);
  assert.match(evaluate([request, read, first, post]).message, /ByteOffset=46080/);
  check(first, [next[0], { ...next[1], ByteOffset: 1 }, next[2]], post);
  check(first, [next[0], { ...next[1], StartLine: 2 }, next[2]], post);
  check(first, [next[0], next[1], next[2].replace('末行', '别行')], post);
  check(first, [...next, { status: 'FAILED' }], post);
  writeFileSync(path, readFileSync(path, 'utf8').replace('数据', '内容'));
  check(first, next, post);
});

test('只读差异回执绑定本成员、本步骤、原补丁和回报前的完整读取，不跨会话借证', t => {
  const { evaluate, request, read, reads, post, output, full } = fixture(t);
  const check = (cmd, ...rest) => {
    const result = evaluate([cmd, ...reads, ...rest]);
    assert.equal(result.ok, false); assert.match(result.message, /deleted\.cs/); assert.match(result.message, /62|补丁/);
  };
  check(request, post); check(request, post, read);
  check(request, [...read, { step_index: 71, created_at: new Date(70000).toISOString() }], post);
  check(request, pages(output, numbered(full), 4100)[0], post);
  check([request[0], { ...request[1], CommandLine: request[1].CommandLine.replace('deleted.cs','elsewhere.cs') }, request[2]], read, post);
  check([request[0], request[1], request[2].replace('/reviewer/', '/someone/')], read, post);
  check(request, [read[0], { Path: output.replace('reviewer', 'someone') }, read[2]], post);
  check(request, [read[0], read[1], read[2].replace('old data', 'bad data')], post);
  check([request[0], request[1], request[2].replace('steps/62/', 'steps/63/')], read, post);
  check([request[0], request[1], request[2].replace('old data', 'bad data')], read, post);
  check([...request, { exit_code: 1 }], read, post);
  const changed = full.slice(0,6000) + full.slice(6000).replace('old data', 'bad data');
  writeFileSync(output, changed);
  check(request, [read[0], read[1], show(numbered(changed))], post);
  writeFileSync(output, full);
  linkSync(output, output + '.link'); check(request, read, post);
  rmSync(output); check(request, read, post);
});
