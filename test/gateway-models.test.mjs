import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createFixtureEnv } from './helpers/hooks-fixture.mjs';
import { readGateway, parseMagpieModels, gatewayCatalog, gatewayForRoles } from '../src/core/gateway-models.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { resolveEffectivePolicy, getRepoPolicyPath, savePrivatePolicyOverlay } from '../src/core/project-policy.mjs';
import { readEvents } from '../src/core/events.mjs';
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
  const hook = (name, args, workspaceRoot) => dispatchHookEvent('PreToolUse', {
    conversationId: 'test-gateway', workspaceRoot, lastUserInput: '检查', toolCall: { name, args }
  }, env);
  return { env, hook, configure, file };
}

test('网关目录仅保留有效模型，派工与原生角色配置独立保存', t => {
  const { env, configure, file } = fixture(t);
  assert.deepEqual(parseMagpieModels('  cloud/core  核心模型  low/high/max\ncloud/test  https://invalid\nother  invalid'), [
    { id: 'cloud/core', label: '核心模型', efforts: ['low', 'high', 'max'] }
  ]);
  assert.deepEqual(readGateway().tiers.flash_lite, []);
  const catalog = gatewayCatalog(readGateway());
  assert.deepEqual(catalog.models.map(m => m.id), ['cloud/core', 'cloud/fast']);
  assert.deepEqual(catalog.gateway.bound, ['cloud/fast:max']);
  assert.equal(catalog.effortLabels.xhigh, 'Extra');
  const qg = () => loadSettings(env).modules.quotaGuard;
  const native = qg().nativeRouting;
  assert.equal(qg().gatewayRouting.roles.l1Core, '');
  assert.equal(qg().gatewayRouting.roles.monitor, 'cloud/fast:max');
  const save = patch => saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, ...patch } } } }, env);
  save({ roles: { l1Core: 'cloud/core:high', monitor: 'cloud/fast:max' } });
  save({ workflowModel: 'cloud/fast:low' });
  assert.equal(qg().gatewayRouting.roles.l1Core, 'cloud/core:high');
  assert.equal(qg().modelRouting.roles.monitor, 'flash');
  saveSettings(loadSettings(env), { ...env, replace: true });
  configure(false);
  assert.deepEqual(qg().modelRouting, native);
  configure(true);
  assert.equal(qg().gatewayRouting.workflowModel, 'cloud/fast:low');
  assert.equal(qg().gatewayRouting.roles.l1Core, 'cloud/core:high');
  assert.equal(qg().modelRouting.workflowModel, '未绑定');
  writeFileSync(file, '{');
  assert.equal(readGateway(), null);
  assert.deepEqual(qg().modelRouting, native);
});

test('旧工作流迁移和显式留空经反复保存仍暂停派工，项目策略保留网关绑定', t => {
  const { env, hook } = fixture(t);
  assert.equal(loadSettings(env).modules.quotaGuard.gatewayRouting.workflowModel, 'cloud/fast:max');
  mkdirSync(join(env.root, '.tiangong'), { recursive: true });
  writeFileSync(getRepoPolicyPath(env.root), JSON.stringify({ version: 1, profile: 'light_mode' }));
  for (const workflowModel of ['inherit', '']) {
    saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, workflowModel, researchSubagentModel: 'cloud/fast:max' } } } }, env);
    saveSettings(loadSettings(env), { ...env, replace: true });
    const merged = resolveEffectivePolicy(loadSettings(env), env.root, env);
    assert.ok(merged.hasRepoConfig);
    const guard = merged.settings.modules.quotaGuard;
    assert.equal(guard.gatewayRouting.workflowModel, '');
    assert.equal(guard.modelRouting.workflowModel, '未绑定');
    assert.equal(guard.modelRouting.researchSubagentModel, 'flash');
    assert.deepEqual(gatewayForRoles(guard.modelRouting.roles), readGateway());
    assert.equal(hook('run_workflow', { Script: 'agent("check")' }, env.root).decision, 'deny');
  }
  assert.equal(readEvents({ ...env, rule: 'gateway_model_unbound' }).length, 2);
});

for (const source of ['本机私有', '仓库共享']) {
  test(`浏览器派工在${source}策略下保留网关档位，强度失去绑定时拒绝派工`, t => {
    const { env, hook, file, configure } = fixture(t);
    const profile = 'heavy_engineering';
    if (source === '本机私有') {
      savePrivatePolicyOverlay(env.root, { profile, overrides: {} }, env);
    } else {
      mkdirSync(join(env.root, '.tiangong'), { recursive: true });
      writeFileSync(getRepoPolicyPath(env.root), JSON.stringify({ version: 1, profile }));
    }
    const policy = resolveEffectivePolicy(loadSettings(env), env.root, env);
    assert.ok(source === '本机私有' ? policy.hasPrivateOverlay : policy.hasRepoConfig);
    const browser = () => hook('invoke_subagent', { TypeName: 'browser', Model: 'flash', Prompt: '检查面板' }, env.root);
    const result = browser();
    assert.equal(result.decision, 'allow');
    assert.equal(result.overwrite?.Model ?? 'flash', 'flash');

    // 验证实际执行了网关路由，排除 Hook 异常时默认放行造成的假通过。
    writeFileSync(file, JSON.stringify({ gateway: { enabled: true }, models: {
      tiers: { flash: ['cloud/fast:max'], flashLite: ['cloud/fast:low'] }
    } }));
    saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, researchSubagentModel: 'cloud/fast:low' } } } }, env);
    assert.equal(browser().overwrite?.Model, 'flash_lite');
    configure(true);
    const rejected = browser();
    assert.equal(rejected.decision, 'deny');
    assert.match(rejected.reason, /cloud\/fast:low.*未绑定/);
  });
}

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
  assert.equal(research('inherit').decision, 'deny');
});

test('按完整模型区分子代理、工作流、角色，绑定漂移后不派给错误模型', t => {
  const { env, hook, file } = fixture(t);
  const bind = ids => writeFileSync(file, JSON.stringify({ gateway: { enabled: true }, models: {
    tiers: { flash: ['cloud/fast:max'], flashLite: ids }
  } }));
  bind(['cloud/fast:low']);
  saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, researchSubagentModel: 'cloud/fast:low',
    workflowModel: 'cloud/fast:max', roles: { monitor: 'cloud/fast:low' } } } } }, env);
  const research = () => hook('invoke_subagent', { TypeName: 'research', Model: 'flash', Prompt: '检查' });
  const monitor = () => hook('swarm', { action: 'add', name: 'monitor', model: 'flash' });
  const workflow = () => hook('run_workflow', { Script: 'agent("check", model=args["model"])', Args: { model: 'inherit' } });
  assert.equal(research().overwrite.Model, 'flash_lite');
  assert.equal(monitor().overwrite.model, 'flash_lite');
  assert.equal(workflow().overwrite.Args.model, 'flash');
  for (const ids of [[], ['cloud/fast:high'], ['cloud/fast:low', 'cloud/other'], ['cloud/fast']]) {
    bind(ids);
    assert.equal(research().decision, 'deny');
    assert.equal(monitor().decision, 'deny');
    assert.equal(workflow().overwrite.Args.model, 'flash');
  }
  saveSettings({ modules: { quotaGuard: { modelRouting: { gateway: true, workflowModel: 'cloud/fast:low' } } } }, env);
  assert.equal(workflow().decision, 'deny');
  assert.equal(hook('run_workflow', { Script: 'agent("check")' }).decision, 'deny');
  const rejected = readEvents({ ...env, rule: 'gateway_model_unbound', action: 'deny' });
  assert.deepEqual(new Set(rejected.map(item => item.target)), new Set(['invoke_subagent', 'swarm.add', 'run_workflow']));
  bind(Array.from({ length: 9 }, (_, i) => `cloud/model${i}:low`));
  assert.equal(readGateway().tiers.flash_lite.length, 9);
  assert.equal(workflow().decision, 'deny');
  bind(['cloud/fast:low']);
  assert.equal(workflow().overwrite.Args.model, 'flash_lite');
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
  assert.equal(verify({ models: ['cloud/fast:medium'] }), '');
  assert.equal(verify({ models: ['cloud/fast'] }), '');
  for (const patch of [{ parent: 'other' }, { id: 'other' }, { descriptor: {} }, { models: ['cloud/core'] }, { models: ['cloud/fast:max', 'cloud/core'] }]) assert.equal(verify(patch), '');
  assert.equal(verify({}, [receipt, receipt]), '');
  assert.equal(verify({}, [{ ...receipt, passed: false }]), '');
  created.tier = 'inherit';
  assert.equal(verify({}), '');
  assert.equal(verify({ models: ['cloud/core'] }), '');
  created.tier = 'pro';
  assert.equal(verify({}), '');
  assert.equal(verify({ models: ['cloud/core'] }), '');
  created.parentModel = 'cloud/core:high';
  assert.equal(verify({ models: ['cloud/core:medium'] }), '');
  assert.equal(verify({ models: ['cloud/other'] }), '');
  created.tier = 'flash_lite';
  assert.equal(verify({ models: ['cloud/core:medium'] }), '');
  assert.equal(verifiedMemberModel(child, [], {}), 'cloud/fast:max');
});
