import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { captureScopedBlueprintSnapshot } from '../src/core/blueprint-snapshot.mjs';
import { checkSliceDelivery, transferBlueprintBaseline, verifyStoredDelivery, collectBlueprintReceipts, evaluateSliceEvidence, evaluateBlueprintEvidence } from '../src/core/blueprint-evidence.mjs';
import { writeBlueprint, matchPathToScopes as match, initBlueprint, reviseBlueprint, readBlueprint, computeBlueprintHash, validateBlueprint, advanceBlueprintStage, setBlueprintPaused } from '../src/core/blueprint.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-wave-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work'), dataDir = join(dir, 'data'), appDataDir = join(dir, 'ag');
  for (const d of [workspaceRoot, dataDir, appDataDir]) mkdirSync(d);
  return { workspaceRoot, dataDir, appDataDir, conversationId: 'root' };
}

test('四片共享未提交契约：只计算自身写入，依赖内容仍参与版本且跨阶段不重复领写', t => {
  const { workspaceRoot: root } = temp(t);
  execFileSync('git', ['init', '-q', root]);
  const put = (file, text = 'data') => writeFileSync(join(root, file), text);
  mkdirSync(join(root, 'base'));
  for (let i = 0; i < 41; i++) put(`base/f${i}`);
  for (const count of [8, 13, 24, 48]) {
    const folder = `m${count}`;
    mkdirSync(join(root, folder));
    for (let i = 0; i < count; i++) put(`${folder}/f${i}`);
    const read = (inputs = ['base/**']) => captureScopedBlueprintSnapshot(root, {
      scopes: [`${folder}/**`], inputs, contractFiles: ['base/**'], match });
    const s = read();
    assert.ok(s.ok); assert.equal(s.scopedFiles.length, count);
    assert.equal(Object.keys(s.inputVersions).length, 41);
    assert.equal(read(['**']).scopedFiles.length, count);
    put('base/f0', 'changed'); assert.notEqual(read().scopedDigest, s.scopedDigest); put('base/f0');
  }
});

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const ok = 'Command exited with code 0.\n\nCommand output:\n';
function sample(t) {
  const { workspaceRoot, appDataDir } = temp(t);
  const dir = join(appDataDir, 'brain/root/.system_generated');
  const receipt = (calls, memberDir = dir) => collectBlueprintReceipts(calls.flatMap(([name, args, content, extra], i) => [
    { type: 'PLANNER_RESPONSE', created_at: new Date(2000 + i * 1000).toISOString(), tool_calls: [{ name, args }] },
    { type: 'GENERIC', status: 'DONE', created_at: new Date(2200 + i * 1000).toISOString(), step_index: 65 + i * 2, content, ...extra }
  ]), workspaceRoot, { memberDir });
  const file = 'src/current.cs';
  const cmd = 'node check.mjs';
  const verify = ['run_command', { CommandLine: cmd, Cwd: workspaceRoot }, ok + 'passed', { exit_code: 0 }];
  const member = (name, receipts) => ({ id: hash(name), parent: 'root', idle: true, name, models: ['core'], receipts, tools: receipts.map(r => r.name) });
  const slice = { id: 'S', owner: 'eng', tier: 'L1', writeScopes: ['src/**'], verifyCmd: cmd };
  const evaluate = (calls, writes = [], check = evaluateSliceEvidence) => check({
    root: 'root', workspaceRoot, match, slice, stage: 'verify', roles: { codeReviewer: 'core', l1Core: 'core' },
    snapshot: { ok: true, files: [file], digest: 'snapshot', frozenAt: 100 }, checkpoint: { digest: 'snapshot', at: 1500 },
    phase: { stages: { build: { waves: [{ slices: [slice] }] }, review: {}, verify: {}, land: { regressionCmd: cmd } } },
    members: [member('root', receipt(calls)), member('eng', receipt([['edit_file', {Path: join(workspaceRoot,file)},'Edited.'], ...writes])),
      member('reviewer', [{ name:'read_file', path:file, at:3000, passed:true, range:[1,2,2] },
        { name:'post_message', report:'TG-REVIEW snapshot PASS 0/0/0\n检查实际交回差异与依赖，未发现问题。', passed:true, at:4000 }])]
  });
  return { evaluate, verify, workspaceRoot, file, dir };
}

test('主规划长输出仅在同一步完整读回后可用，失败、跳过、错目录、错步和后续失败仍拒绝', t => {
  const { evaluate, verify, dir } = sample(t);
  const folder = join(dir,'steps/65'); mkdirSync(folder,{recursive:true});
  const file = join(folder,'output.txt');
  for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    for (const skipped of [false,true]) {
      const text = ok + 'test passed\n'.repeat(600) + (skipped ? 'skipped: 1\n' : 'success\n') + 'case passed\n'.repeat(600);
      writeFileSync(file,text);
      const preview = `The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(file).href}.\n\nHere is a preview with the middle of the output truncated:\n${text.slice(0,4948)}\n<truncated ${text.length-9896} of ${text.length} bytes from the middle of the output>\n${text.slice(-4948)}`;
      const command = [verify[0],verify[1],preview,verify[3]];
      const lines = text.trimEnd().split('\n');
      const body = `Showing lines 1-${lines.length} of ${lines.length}\n` + lines.map((l,i)=>`${i+1}: ${l}`).join('\n');
      const read = ['read_file',{Path:file},body];
      const run = calls => evaluate(calls, [], check).ok;
      assert.equal(run([command,read]),!skipped);
      assert.equal(run([command]),false);
      assert.equal(run([command,[read[0],{Path:join(dir, 'steps/66/output.txt')},body]]),false);
      assert.equal(run([command,[read[0],read[1],body.replace('test passed','bad content')]]),false);
      assert.equal(run([[command[0],command[1],preview,{exit_code:1}],read]),false);
      assert.equal(run([[command[0],{...verify[1],Cwd:tmpdir()},preview,verify[3]],read]),false);
      assert.equal(run([command,read,[verify[0],verify[1],'Command exited with code 1.']]),false);
    }
  }
});

test('临时脚本必须同成员创建、调用和清理；脚本目标受范围约束且载体不提供业务写入证明', t => {
  const { evaluate, workspaceRoot, file, verify } = sample(t);
  const script = join(tmpdir(), 'tg-test-carrier.py');
  const path = join(workspaceRoot, file).replaceAll('\\', '/');
  const code = `files = [r"${path}"]\nfor path in files:\n    with open(path, "wb") as f:\n        f.write(text.encode("utf-8"))`;
  const audit = `import os\nroot = r"${workspaceRoot}"\nfor dirpath, _, names in os.walk(root):\n    print(names)`;
  const create = source => ['write_file', { Path: script.replaceAll('\\', '/'), Content: source }, 'Created file.'];
  const run = ['run_command', { CommandLine: `python -I "${script}"` }, ok];
  const clean = ['run_command', { CommandLine: `Remove-Item -LiteralPath "${script}" -Force` }, ok];
  for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    const accepts = writes => evaluate([verify], writes, check).ok;
    for (const source of [code, audit]) assert.ok(accepts([create(source), run, clean]));
    for (const writes of [[create(code)], [create(code), run], [create(code), clean, run],
      [create(code), [run[0], run[1], 'Command exited with code 1.'], clean],
      [create(code.replace(path, path.replace('src/current.cs','elsewhere.txt'))), run, clean],
      [create(code.replace('for path', 'files.append(other)\nfor path')), run, clean],
      [create(audit + '\nos.remove(path)'), run, clean],
      [create(code), [run[0], { CommandLine: run[1].CommandLine + '; echo ok' }, ok], clean]]) assert.ok(!accepts(writes));
  }
});

const phase = (id, slices, requires = []) => ({ id, title: id, requires, stages: {
  freeze: { contracts: [] }, build: { waves: slices.map((s,i) => ({ id: 'W' + i, slices: [s] })) },
  review: { strategy: 'single', invariants: ['独立完整读回'] }, verify: { mode:'live', entryPoints:['入口'] }, land: { regressionCmd:'npm test' } } });
const slice = (id, contracts = [], requires = []) => ({ id, title: id, owner: 'owner-' + id, tier: 'L2',
  writeScopes: [`src/${id}.js`], inputs: [], requires, dependsOn: [], producesContracts: contracts, verifyCmd: 'npm test' });
const plan = phases => ({ version: 3, kind: 'engineering', goal:'验证读写归属', orchestration:'swarm', envCheck:{checked:true}, phases });

test('新蓝图拒绝 Git 全局参数、带空格路径、无效命令链和空成功', t => {
  const opts = temp(t);
  for (const verifyCmd of ['git -C "a b" status --short', 'git -c color.ui=false -C a diff', '"some dir/git.exe" --no-optional-locks log',
    'git -C a status && echo ok', 'echo ok && true', 'node -e "process.exit(0)"', 'npm test --dry-run']) {
    assert.equal(initBlueprint(plan([phase('P', [{ ...slice('S'), verifyCmd }])]),opts).ok,false,verifyCmd);
  }
});

test('同阶段合流、跨阶段消费：上游未提交时不重复派审，契约漂移不得借旧证', t => {
  const opts = temp(t), proof = createBlueprintProof(opts);
  const init = initBlueprint(plan([phase('P1', [slice('A',['api']),slice('B',['bundle'],['contract:api'])]),
    phase('P2', [slice('C',[],['contract:bundle','landed:P1'])])]),proof.opts());
  assert.ok(init.ok,JSON.stringify(init.validation));
  proof.land('P1');
  const bp = readBlueprint(init.blueprintPath), p2 = bp.phases[1], dest = p2.stages.build.waves[0].slices[0];
  const check = () => checkSliceDelivery(bp,p2,dest,'checkpoint',{...proof.opts(),match});
  const file = join(opts.workspaceRoot,'src/B.js'), old = readFileSync(file);
  writeFileSync(file,'drift'); assert.equal(check().ok,false); writeFileSync(file,old);
  assert.equal(proof.land('P2').blueprintStatus,'completed');
});

test('旧图暂停后按用户签名替换待审与待开工的空机检：只改目标，必须新快照，旧审批不可重放', t => {
  const opts = temp(t), proof = createBlueprintProof(opts);
  const init = initBlueprint(plan([phase('P1',[slice('A',['api']),slice('B',[],['contract:api'])]),phase('P2',[slice('C')])]),proof.opts());
  assert.ok(init.ok,JSON.stringify(init.validation));proof.accept('A');
  const original = readBlueprint(init.blueprintPath), oldHash = original.approvalHash;
  const freeze = original.runtime.sliceEvidence.A, b = original.phases[0].stages.build.waves[1].slices[0];
  // 在隔离夹具还原旧版批准过的查询命令及交回状态；生产代码不允许新建这种蓝图。
  b.verifyCmd = original.phases[1].stages.build.waves[0].slices[0].verifyCmd = 'git -C work status --short';
  original.approvalHash = computeBlueprintHash(original);
  for (const p of original.phases) assert.ok(transferBlueprintBaseline(original,p,oldHash,proof.opts()));
  writeFileSync(join(opts.workspaceRoot,'src/B.js'),'x');
  const cp = checkSliceDelivery(original, original.phases[0], b, 'checkpoint',{ ...proof.opts(),match });
  assert.ok(cp.ok,cp.message); b.status='in_review';original.paused=true;
  original.runtime.sliceEvidence.B = {reviewStatus:'in_review',outputDigest:cp.scopedDigest,verifyCmd:b.verifyCmd};
  writeBlueprint(init.blueprintPath,original);
  const revision = {base:original.approvalHash,reason:'替换无效验证',changes:[{sliceId:'B',verifyCmd:'node verify.mjs'},{sliceId:'C',verifyCmd:'npm test'}]};
  const run = (dryRun, patch=revision) => reviseBlueprint({...proof.opts(),revision:patch,dryRun});
  const before = readFileSync(init.blueprintPath,'utf8'), preview = run(true);
  assert.ok(preview.ok,preview.message); assert.equal(run(false).ok,false);
  assert.equal(run(true,{...revision,changes:[{sliceId:'A',verifyCmd:'npm test'}]}).ok,false);
  assert.equal(run(true,{...revision,changes:[{sliceId:'B',verifyCmd:'git -C . status'}]}).ok,false);
  assert.equal(readFileSync(init.blueprintPath,'utf8'),before);
  appendFileSync(join(opts.appDataDir,'brain/root/.system_generated/logs/transcript_full.jsonl'),JSON.stringify({type:'USER_INPUT',status:'DONE',
    created_at:new Date().toISOString(),content:`<USER_REQUEST>批准调度修订 ${preview.signature}</USER_REQUEST>`})+'\n');
  assert.equal(run(false,{...revision,reason:'换一个理由'}).ok,false);
  const applied = run(false);assert.ok(applied.ok,applied.message);assert.equal(run(false).ok,false);
  const current = readBlueprint(init.blueprintPath);assert.ok(current.paused && validateBlueprint(current).ok);
  assert.equal(current.runtime.sliceEvidence.A.receiptRef,freeze.receiptRef);
  assert.ok(verifyStoredDelivery(current,{...proof.opts(),match,sliceIds:new Set(['A'])}).ok);
  assert.equal(current.runtime.sliceEvidence.B.outputDigest,'');
  assert.ok(setBlueprintPaused({...proof.opts(),paused:false}).ok);
  assert.equal(advanceBlueprintStage({...proof.opts(),sliceId:'B',status:'accepted'}).ok,false);
  proof.advance({sliceId:'B',status:'in_review'});
  assert.notEqual(readBlueprint(init.blueprintPath).runtime.sliceEvidence.B.outputDigest,cp.scopedDigest);
});
