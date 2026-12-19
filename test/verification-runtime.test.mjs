import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { initBlueprint, approveBlueprint, checkWriteScopesConflict, readBlueprint, computeBlueprintHash, matchPathToScopes } from '../src/core/blueprint.mjs';
import { checkBlueprintDelivery, collectBlueprintReceipts, readVerificationRuns } from '../src/core/blueprint-evidence.mjs';
import { verificationReceipts } from '../src/core/blueprint-review-reads.mjs';
import { checkVerificationPolicy, qualifies, verificationConflict } from '../src/core/verification-policy.mjs';
import { summarizeRuns } from '../src/core/verification-tasks.mjs';
import { verificationDiagnostic } from '../src/cli/verification-cli.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opts = { conversationId:'root' };
  for (const name of ['workspaceRoot','appDataDir','dataDir']) {
    opts[name] = join(dir,name);
    mkdirSync(opts[name]);
  }
  return opts;
}
const command = 'dotnet test suite.sln -c Release';
const ok = 'Command exited with code 0.\n\nCommand output:\n已通过! - 失败: 0，通过: 2，已跳过: 0，总计: 2，持续时间: 1 s - App.dll (net10.0)';
const rule = { command, level:'L2', isolated:true, expectedTests:2, reads:['src/**'], resources:['test:local'], environmentFiles:['runtime.lock'] };
const slice = { id:'A', title:'业务模块', owner:'writer', tier:'L2', writeScopes:['src/a.js'], dependsOn:[], inputs:[], resources:[], verifyCmd:command };
const plan = { version:3, kind:'engineering', goal:'隔离验证', orchestration:'swarm', envCheck:{checked:true}, verification:[rule], requirements:[], createdAt:1,
  phases:[{id:'P', title:'阶段', stages:{freeze:{contracts:[]},build:{waves:[{id:'W',slices:[slice]}]},
    review:{strategy:'single',invariants:['独立审查']}, verify:{mode:'live',entryPoints:['入口']}, land:{regressionCmd:command}}}] };

test('隔离验证绑定批准、环境、统计和原始主规划回执，切片通过后阶段不重跑，后续失败不得借用', t => {
  const env = temp(t), proof = createBlueprintProof(env);
  const runtime = join(env.workspaceRoot,'runtime.lock');
  writeFileSync(runtime,'1');
  const init = initBlueprint(plan,proof.opts());
  assert.equal(init.status,'needs_confirmation',JSON.stringify(init.validation));
  assert.ok(approveBlueprint(proof.opts()).ok);
  const current = () => readBlueprint(init.blueprintPath);
  const before = current();
  before.verification[0].expectedTests++;
  assert.notEqual(computeBlueprintHash(before),before.approvalHash);
  proof.advance({phaseId:'P',stage:'freeze'});
  proof.accept('A',ok);
  proof.advance({phaseId:'P',stage:'review',status:'in_progress'});
  proof.review(current().phases[0].checkpoint.digest,[slice]);
  proof.advance({phaseId:'P',stage:'review'});
  const check = () => { const bp=current();return checkBlueprintDelivery(bp,bp.phases[0],'verify',{...proof.opts(),match:matchPathToScopes}); };
  const replay=check();
  assert.equal(replay.ok,true,JSON.stringify(replay));
  assert.deepEqual(replay.reused,['A']);
  assert.equal(readVerificationRuns(current(),proof.opts()).items[0].runs,1);
  // 在隔离副本模拟已经完成的归属转移，只接纳同项目、同工作树且被列为前棒的真实根回执。
  const next = createBlueprintProof({...env,conversationId:'next'});
  next.verify('node unrelated.mjs');
  const transferred = current();
  transferred.activeConversationId = 'next';
  transferred.runtime.generation++;
  transferred.runtime.previousRoots = ['root'];
  const relay = () => checkBlueprintDelivery(transferred,transferred.phases[0],'verify',{...next.opts(),match:matchPathToScopes});
  assert.deepEqual(relay().reused,['A']);
  transferred.runtime.previousRoots = [];
  assert.equal(relay().ok,false);
  writeFileSync(runtime,'2');assert.ok(!check().ok);
  writeFileSync(runtime,'1');assert.ok(check().ok);
  proof.verify(command,ok.replace('通过: 2','通过: 1').replace('总计: 2','总计: 1'));
  assert.ok(!check().ok);
  proof.verify(command,ok);assert.ok(check().ok);
  proof.verify(command,'Command exited with code 1.');assert.ok(!check().ok);
});

test('后台验证仅允许无交叉工作，禁止不完整约定与无目录、无统计或跳过的回执', () => {
  assert.deepEqual(checkVerificationPolicy(plan),[]);
  for (const bad of [{isolated:false},{expectedTests:0},{command:'npm run test:first'},{reads:[]},{environmentFiles:['../private']},{level:'L5'}]) {
    assert.ok(checkVerificationPolicy({...plan,verification:[{...rule,...bad}]}).length);
  }
  const other = { verifyCmd:'node other.mjs', writeScopes:['docs/**'], resources:[] };
  const conflict = item => verificationConflict(plan,new Set([command]),item,checkWriteScopesConflict);
  assert.equal(conflict(other),'');
  assert.ok(conflict({...other,resources:['test:local']}));
  assert.ok(conflict({...other,writeScopes:['src/b.js']}));
  const valid = {command,at:100,completedAt:200,passed:true,cwd:process.cwd(),tests:{ok:true,total:2,passed:2}};
  assert.ok(qualifies(rule,valid,process.cwd()));
  for (const patch of [{cwd:''},{tests:{}},{skipped:true},{started:true},{completedAt:1}]) assert.ok(!qualifies(rule,{...valid,...patch},process.cwd()));
});

test('宿主后台任务绑定同一会话、任务、步骤与终态；静默不等于失败，长输出须读全', t => {
  const env=temp(t), memberDir=join(env.appDataDir,'brain/root/.system_generated');
  const step=join(memberDir,'steps/5');mkdirSync(step,{recursive:true});
  const at=new Date().toISOString();
  const start=[{type:'PLANNER_RESPONSE',created_at:at,tool_calls:[{name:'run_command',args:{CommandLine:command,Cwd:env.workspaceRoot}}]},
    {type:'GENERIC',status:'RUNNING',created_at:at,step_index:5,content:'Tool is running as a background task with task id: root/task-5'}];
  const end = body => ({type:'SYSTEM_MESSAGE',source:'SYSTEM',status:'DONE',created_at:at,step_index:7,
    content:`The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${at} sender=root/task-5 priority=MESSAGE_PRIORITY_HIGH content=Task id "root/task-5" finished with result:\n${body}\nLog: ${pathToFileURL(join(memberDir,'tasks/task-5.log'))}\n</SYSTEM_MESSAGE>`});
  const collect=(...events)=>collectBlueprintReceipts([...start,...events],env.workspaceRoot,{memberDir});
  const normal = end('Duration: 40s\n'+ok);
  const active = summarizeRuns({...plan, requirements:[{command,id:'R1'}]},[{receipts:collect()}],Date.parse(at)+125000);
  assert.deepEqual(active.items[0].targets,['A','阶段:P','验收:R1']);
  assert.ok(active.pending.has(command) && active.items[0].quiet);
  assert.equal(summarizeRuns(plan,[{receipts:collect(normal)}],Date.parse(at)+125000).pending.size,0);
  assert.equal(collect(normal).at(-1).tests.passed,2);
  for(const patch of [{source:'MODEL'},{status:'FAILED'},{content:normal.content.replace('sender=root','sender=other')},
    {content:normal.content.replace('task-5.log','task-7.log')},{truncated_fields:['content']}]) assert.equal(collect({...normal,...patch}).length,1);
  const text='Duration: 40s\n'+ok, file=join(step,'output.txt');writeFileSync(file,text);
  const message=end(`The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(file)}.\n\nHere is a preview with the middle of the output truncated:\n${text.slice(0,50)}\n<truncated ${Buffer.byteLength(text.slice(50,-10))} of ${Buffer.byteLength(text)} bytes from the middle of the output>\n${text.slice(-10)}`);
  const read=[{type:'PLANNER_RESPONSE',created_at:at,tool_calls:[{name:'read_file',args:{Path:file}}]},
    {type:'GENERIC',created_at:at,status:'DONE',step_index:9,content:'Showing lines 1-5 of 5\n'+text.split('\n').map((s,i)=>`${i+1}: ${s}`).join('\n')}];
  const actual=(...events)=>verificationReceipts({receipts:collect(message,...events)},new Set([command]),{at:1})[1];
  assert.equal(actual().passed,false);
  assert.equal(actual(...read).passed,true,JSON.stringify(actual(...read)));
  writeFileSync(file,text.replace('通过: 2','通过: 1').replace('已跳过: 0','已跳过: 1'));
  assert.equal(actual(...read).passed,false);
});

test('诊断只接收工作区内报告，不把查询当正式验收', t => {
  const {workspaceRoot}=temp(t);
  writeFileSync(join(workspaceRoot,'run.log'),ok);
  assert.equal(verificationDiagnostic('test-report',workspaceRoot,{file:'run.log'}).data.passed,2);
  assert.throws(()=>verificationDiagnostic('test-report',workspaceRoot,{file:'../run.log'}));
  writeFileSync(join(workspaceRoot,'sample.test.js'),'test("fast", fn)');
  writeFileSync(join(workspaceRoot,'times.json'),JSON.stringify([{file:'sample.test.js',durationMs:40000}]));
  const plan = verificationDiagnostic('test-plan',workspaceRoot,{paths:'sample.test.js',file:'times.json'}).data;
  assert.deepEqual(plan.firstRound,[]);
  assert.deepEqual(plan.requiredLater,['sample.test.js']);
});
