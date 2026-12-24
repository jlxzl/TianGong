import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createFixtureEnv } from './helpers/hooks-fixture.mjs';
import { readGateway, parseMagpieModels, gatewayCatalog } from '../src/core/gateway-models.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { verifiedMemberModel } from '../src/core/blueprint-evidence.mjs';

function fixture(t) {
  const env = createFixtureEnv();
  const dir = join(homedir(), '.antigravity');
  assert.equal(homedir(), process.env.USERPROFILE);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  t.after(() => { rmSync(file, { force: true }); env.cleanup(); });
  const configure = enabled => writeFileSync(file, JSON.stringify({ gateway: { enabled }, models: {
    defaultModelId: 'cloud/core', tiers: { flash: ['cloud/fast:max'], flashLite: ['cloud/lite', 'https://invalid'] }
  } }));
  configure(true);
  const hook = (name, args) => dispatchHookEvent('PreToolUse', { conversationId: 'test-gateway', lastUserInput: '检查', toolCall: { name, args } }, env);
  return { env, hook, configure, file };
}

test('网关目录仅保留有效模型，派工与原生角色配置独立保存', t => {
  const { env, configure, file } = fixture(t);
  assert.deepEqual(parseMagpieModels('  cloud/core  核心模型  low/high/max\ncloud/test  https://invalid\nother  invalid'), [
    { id: 'cloud/core', label: '核心模型', efforts: ['low', 'high', 'max'] }
  ]);
  assert.deepEqual(readGateway().tiers.flash_lite, ['cloud/lite']);
  assert.deepEqual(gatewayCatalog(readGateway()).models.map(m => m.id), ['pro', 'flash', 'flash_lite', 'inherit']);
  const qg = () => loadSettings(env).modules.quotaGuard;
  const native = qg().nativeRouting;
  assert.equal(qg().modelRouting.roles.l1Core, 'pro');
  const save = patch => saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, ...patch } } } }, env);
  save({ roles: { l1Core: 'inherit', monitor: 'cloud/test' } });
  save({ workflowModel: 'flash_lite' });
  assert.equal(qg().modelRouting.roles.l1Core, 'inherit');
  assert.equal(qg().modelRouting.roles.monitor, 'flash');
  saveSettings(loadSettings(env), { ...env, replace: true });
  configure(false);
  assert.deepEqual(qg().modelRouting, native);
  configure(true);
  assert.equal(qg().modelRouting.workflowModel, 'flash_lite');
  writeFileSync(file, '{');
  assert.equal(readGateway(), null);
  assert.deepEqual(qg().modelRouting, native);
});

test('网关下研究、蜂群和工作流只使用宿主接受的档位', t => {
  const { hook, env } = fixture(t);
  const research = Model => hook('invoke_subagent', { TypeName: 'research', Model, Prompt: '检查' });
  for (const tier of ['flash', 'pro', 'flash_lite']) {
    const res = research(tier);
    assert.notEqual(res.decision, 'deny');
    assert.equal(res.overwrite?.Model ?? tier, tier);
  }
  for (const model of ['cloud/core', 'Gemini Helium (High)']) {
    assert.equal(research(model).decision, 'deny');
    for (const action of ['add', 'model']) assert.equal(hook('swarm', { action, name: 'dev', model }).decision, 'deny');
  }
  assert.equal(hook('swarm', { action: 'add', name: 'dev', model: 'pro' }).decision, 'allow');
  const workflow = (Script, Args = {}) => hook('run_workflow', { Script, Args });
  const invoke = 'agent("check", model=m)';
  const bind = 'm = args.get("model", "flash")\n';
  assert.notEqual(workflow(bind + invoke, { model: 'pro' }).decision, 'deny');
  assert.equal(workflow(bind + invoke, { model: 'pro', Model: 'flash' }).decision, 'deny');
  assert.equal(workflow(bind + invoke, { Model: 'pro' }).decision, 'deny');
  assert.equal(hook('run_workflow', { ScriptPath: join(env.dataDir, 'missing.py') }).decision, 'deny');
  for (const script of ['agent("check", model="cloud/core")', 'agent("check", model=args.get("model") or other)', bind + 'm="cloud/core"\n' + invoke, invoke + '\n' + bind]) {
    assert.equal(workflow(script).decision, 'deny', script);
  }
  for (const script of [
    `args['model']='cloud/core'\nagent('check', model=args['model'])`,
    `args.update(model='cloud/core')\n${bind}${invoke}`,
    `${bind}for m in ['cloud/core']:\n    ${invoke}`,
    `${bind}def dispatch(m):\n    ${invoke}`,
    `${bind}m, item = ('cloud/core', 1)\n${invoke}`,
    `alias = args\nalias['model'] = 'cloud/core'\n${bind}${invoke}`,
    `def dispatch(args):\n    agent('check', model=args['model'])`,
    `args['model'], item = ('cloud/core', 1)\nagent('check', model=args['model'])`,
    `def dispatch(args={'model':'cloud/core'}):\n    agent('check', model=args['model'])\ndispatch()`,
    `key = 'model'\nargs[key], item = ('cloud/core', 1)\n${bind}${invoke}`
  ]) assert.equal(workflow(script, { model: 'pro' }).decision, 'deny', script);
  assert.notEqual(workflow(`${bind}for item in args['items']:\n    agent(item, model=m)`, { model: 'pro', items: ['检查'] }).decision, 'deny');
  for (const script of [
    `# args.update(model='ignored')\n${bind}agent('for m in items', model=m)`,
    `model = args['model']\nagent('check', model=model)`,
    `agent('check', model=args [ 'model' ])`,
    `agent('check', model=args.get('model', 'flash'))`,
    `call_tool('read_file', args={'Path': args['path']})\n${bind}${invoke}`
  ]) assert.notEqual(workflow(script, { model: 'pro' }).decision, 'deny', script);
  saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, researchSubagentModel: 'inherit' } } } }, env);
  assert.notEqual(research('inherit').decision, 'deny');
});

test('派工回执必须对应同一个成员、父会话、角色和实际模型', t => {
  const { env } = fixture(t);
  const { roles } = loadSettings(env).modules.quotaGuard.modelRouting;
  const descriptor = { role: '审查', typeName: 'research' };
  const child = { id: 'child', name: 'research', descriptor, parent: 'parent', models: ['cloud/fast:max'] };
  const created = { id: child.id, ...descriptor, tier: 'flash', parentModel: 'cloud/core' };
  const receipt = { passed: true, created };
  const id = createHash('sha256').update(JSON.stringify(child.parent)).digest('hex');
  const verify = (patch, receipts = [receipt]) => verifiedMemberModel({ ...child, ...patch }, [{ id, receipts }], roles);
  assert.equal(verify({}), 'flash');
  for (const patch of [{ parent: 'other' }, { id: 'other' }, { descriptor: {} }, { models: ['cloud/core'] }, { models: ['cloud/fast:max', 'cloud/core'] }]) assert.equal(verify(patch), '');
  assert.equal(verify({}, [receipt, receipt]), '');
  assert.equal(verify({}, [{ ...receipt, passed: false }]), '');
  created.tier = 'inherit';
  assert.equal(verify({}), '');
  assert.equal(verify({ models: ['cloud/core'] }), 'inherit');
  created.tier = 'pro';
  assert.equal(verify({}), '');
  assert.equal(verify({ models: ['cloud/core'] }), 'pro');
  created.parentModel = 'cloud/core:high';
  assert.equal(verify({ models: ['cloud/core:medium'] }), 'pro');
  assert.equal(verify({ models: ['cloud/other'] }), '');
  created.tier = 'flash_lite';
  assert.equal(verify({ models: ['cloud/core:medium'] }), '');
  assert.equal(verifiedMemberModel(child, [], {}), 'cloud/fast:max');
});
