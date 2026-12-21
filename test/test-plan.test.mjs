import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batches, gitChanges, planTests, pools, t2Specialties, workers } from '../scripts/test-plan.mjs';
import { estimates, readHistory, report, saveProfile } from '../scripts/test-profile.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const write = (file, text = '') => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('test/fresh-env-e2e.test.mjs');
  write('test/other.test.mjs');
  return { root, write, related: (...paths) => planTests({ root, mode: 'related', paths }) };
}

test('全量自动纳入所有测试且每个文件只执行一次，计时独占一批', async () => {
  const { files } = await planTests();
  const expected = readdirSync('test').filter(file => file.endsWith('.test.mjs')).map(file => 'test/' + file).sort();
  const groups = batches(files);
  assert.deepEqual(groups[0], ['test/fresh-env-e2e.test.mjs']);
  assert.deepEqual(groups.flat().sort(), expected);
  assert.deepEqual(batches(groups[0]), [groups[0]]);
  assert.deepEqual(batches(['test/x.test.mjs']), [['test/x.test.mjs']]);
  assert.ok(groups[1].slice(0, 3).includes('test/w2b-replay.test.mjs'));
});

test('首批失败仍执行第二批，两个进程均有预载，最终退出码保持失败', t => {
  const { root, write } = fixture(t);
  write('dist/hook-dispatch.mjs');
  write('test/helpers/isolate-tiangong-home.mjs', 'globalThis.preloaded = true;');
  const prefix = "import test from 'node:test'; import assert from 'node:assert/strict';";
  write('test/fresh-env-e2e.test.mjs', prefix + "test('first', () => { assert.ok(globalThis.preloaded); assert.fail('first-batch-error'); });");
  write('test/other.test.mjs', prefix + "test('second', () => { assert.ok(globalThis.preloaded); console.log('second-batch-done'); });");
  write('test/w2b-replay.test.mjs', prefix + "test('heavy', () => assert.ok(globalThis.preloaded));");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const script = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /first-batch-error/);
  assert.match(result.stdout, /second-batch-done/);
  if (Number(process.versions.node.split('.')[0]) >= 24) {
    assert.match(result.stdout, /合计 3 条，通过 2，失败 1/);
    const [profile] = readHistory(root);
    assert.equal(profile.success, false);
    assert.deepEqual(Object.keys(profile.files).sort(), ['test/fresh-env-e2e.test.mjs', 'test/other.test.mjs', 'test/w2b-replay.test.mjs']);
    assert.deepEqual(profile.cases.map(item => item.name).sort(), ['first', 'heavy', 'second']);
    for (const item of profile.cases) assert.ok(profile.files[item.file] >= item.ms && item.ms >= 0);
  }
});

test('快速回归覆盖钩子和记忆，排除大型回放和进程树', async () => {
  const { files } = await planTests({ mode: 'quick' });
  for (const name of ['hooks', 'memory-model']) assert.ok(files.includes('test/' + name + '.test.mjs'));
  assert.equal(new Set(files).size, files.length);
  assert.ok(!files.some(file => /fresh-env-e2e|w2b-replay|dev-servers-(supervisor|topo)/.test(file)));
});

test('关联测试沿静态导入、再导出和动态导入反查，合并多条路径并处理环', async t => {
  const { write, related } = fixture(t);
  write('src/value.mjs', "import './index.mjs'; export const value = 1;");
  write('src/index.mjs', "export { value } from './value.mjs';");
  write('test/direct.test.mjs', "import '../src/value.mjs';");
  write('test/indirect.test.mjs', "await import('../src/index.mjs');");
  const { files } = await related('src\\value.mjs', 'test/direct.test.mjs');
  assert.deepEqual(files, ['test/direct.test.mjs', 'test/indirect.test.mjs']);
  assert.deepEqual((await related('test/other.test.mjs')).files, ['test/other.test.mjs']);
});

test('关联测试补足产物与 UI 入口，未知路径、删除文件和解析错误都回退全量', async t => {
  const { root, write, related } = fixture(t);
  write('src/ui/app.ts', "import '../core/format.mjs';");
  write('src/core/format.mjs');
  write('test/settings-panel.test.mjs');
  const paths = ['src/ui/app.ts'];
  assert.deepEqual((await related(...paths)).files, ['test/settings-panel.test.mjs']);
  assert.deepEqual((await related('src/core/format.mjs')).files, ['test/settings-panel.test.mjs']);
  const all = (await planTests({ root })).files;
  write('unknown.txt');
  write('package.json', '{}');
  for (const file of ['unknown.txt', 'src/deleted.mjs', 'package.json']) {
    assert.deepEqual((await related(...paths, file)).files, all);
  }
  write('test/other.test.mjs', 'import (');
  assert.deepEqual((await related(...paths)).files, all);
});

test('首轮在共享层保留直接命中，多路径不互相挤掉，剩余清单与关联全集无重无漏', async t => {
  const { root, write, related } = fixture(t);
  write('src/shared.mjs');
  write('src/wrapper.mjs', "import './shared.mjs';");
  write('test/z-direct.test.mjs', "import '../src/shared.mjs';");
  for (let i = 0; i < 20; i++) write(`test/indirect-${i}.test.mjs`, "import '../src/wrapper.mjs';");
  const paths = ['src\\shared.mjs', 'test/other.test.mjs'];
  const { files, remaining, reason } = await planTests({ mode: 'first', root, paths });
  assert.match(reason, /覆盖不足/);
  assert.deepEqual(files.slice(0, 2), ['test/other.test.mjs', 'test/z-direct.test.mjs']);
  assert.ok(files.length <= 8 && remaining.length > 0);
  assert.deepEqual([...files, ...remaining].sort(), (await related(...paths)).files);
  assert.deepEqual((await planTests({ mode: 'first', root, paths: ['test/other.test.mjs'] })).remaining, []);
});

test('产物间接命中优先测实际功能，独占计时成本独立计算', async t => {
  const { root, write } = fixture(t);
  write('src/hooks/dispatch.mjs');
  write('test/hooks.test.mjs');
  write('test/hooks-cli-git.test.mjs');
  const plan = await planTests({ root, mode: 'first', paths: ['src/hooks/dispatch.mjs'] });
  assert.deepEqual(plan.files, ['test/hooks.test.mjs', 'test/hooks-cli-git.test.mjs']);
  assert.deepEqual(plan.remaining, ['test/fresh-env-e2e.test.mjs']);
});

test('首轮回退保留已知路径并明确要求全量，删除、未知、全局配置、Git 缺失和解析失败不伪装成全绿', async t => {
  const { root, write } = fixture(t);
  for (const file of (await planTests({ mode: 'quick' })).files) write(file);
  write('package.json', '{}');
  write('missing-mapping.txt');
  write('src/feature.mjs');
  write('test/feature.test.mjs', "import '../src/feature.mjs';");
  const all = (await planTests({ root })).files;
  for (const path of ['missing-mapping.txt', 'package.json', 'src/deleted.mjs', null, 'broken']) {
    if (path === 'broken') write('test/other.test.mjs', 'import (');
    const paths = !path ? [] : path === 'broken' ? ['test/feature.test.mjs'] : [path, 'src/feature.mjs'];
    const plan = await planTests({ mode: 'first', root, paths });
    if (path) assert.ok(plan.files.includes('test/feature.test.mjs'));
    assert.match(plan.reason, /需全量验证/);
    assert.ok(plan.remaining.length > 0 && plan.files.length > 0);
    assert.deepEqual(plan.files.concat(plan.remaining).sort(), all);
  }
});

test('首轮使用有效历史避开超预算文件，只有单个慢目标时仍执行并预警', async t => {
  const { root, write } = fixture(t);
  write('src/a.mjs');
  write('test/a.test.mjs', "import '../src/a.mjs';");
  write('test/b.test.mjs', "import '../src/a.mjs';");
  const row = { mode: 'first', count: 2, elapsedMs: 36_000, buildMs: 2_000, success: true,
    files: { 'test/a.test.mjs': 33_000, 'test/b.test.mjs': 450 }, cases: [{ name: '耗时项', file: 'test/a.test.mjs', line: 12, ms: 30_000 }] };
  saveProfile(row, root);
  write('.test-profile/9999999999999-123.json', '{');
  const history = readHistory(root);
  assert.equal(history.length, 1);
  assert.deepEqual((await planTests({ root, mode: 'first', paths: ['src/a.mjs'] })).files, ['test/b.test.mjs']);
  const slow = await planTests({ root, mode: 'first', paths: ['test/a.test.mjs'] });
  assert.deepEqual(slow.files, ['test/a.test.mjs']);
  assert.match(slow.reason, /可能超预算/);
  const text = report([row, { ...row, files: { 'test/a.test.mjs': 16_500 } }]);
  for (const field of ['趋势', '超预算 6.00s', '构建 2.00s', '耗时项', '+100%']) assert.ok(text.includes(field));
  assert.deepEqual(estimates([{ ...row, success: false }]), new Map());
});

test('全量从历史学习慢文件优先级，重任务限流且不遗漏普通文件和独占计时文件', async () => {
  const { files } = await planTests();
  const cost = estimates([90_000, 1_000, 100_000].map(ms => ({ success: true, files: { 'test/core.test.mjs': ms } })));
  assert.equal(cost.get('test/core.test.mjs'), 90_000);
  const [timing, regular] = batches(files, cost);
  assert.equal(regular[0], 'test/core.test.mjs');
  const queues = pools(regular);
  assert.ok(queues[0].concurrency <= 4);
  assert.ok(queues.reduce((n, queue) => n + queue.concurrency, 0) <= workers);
  assert.deepEqual([...timing, ...queues.flatMap(queue => queue.files)].sort(), files);
  if (workers > 1) {
    assert.equal(queues[1].files[0], 'test/core.test.mjs');
    const balanced = pools(regular, new Map(regular.map(file => [file, 1000])));
    assert.ok(balanced[0].files.length > 7);
    assert.deepEqual(balanced.flatMap(queue => queue.files).sort(), [...regular].sort());
  }
});

test('首轮预览与画像命令只读，预览不触发构建、测试或历史生成', t => {
  const { root } = fixture(t);
  const script = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));
  const invoke = (...args) => execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  const preview = invoke('--first', '--list', 'test/other.test.mjs');
  assert.match(preview, /首轮范围：\r?\ntest\/other\.test\.mjs/);
  assert.match(preview, /待补验清单/);
  assert.match(preview, /npm run build && npm test/);
  assert.match(invoke('--profile'), /暂无测试耗时记录/);
  assert.deepEqual(readdirSync(root), ['test']);
});

test('自动选测包括暂存、未暂存、删除和未跟踪文件，保留含空格和中文的文件名', async t => {
  const { root, write, related } = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=disabled-hooks', ...args], {
    cwd: root, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'no-config') }
  });
  git('init', '-q');
  const quick = await planTests({ mode: 'quick' });
  for (const file of quick.files) write(file);
  git('add', 'test');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  assert.deepEqual(gitChanges(root), []);
  assert.deepEqual((await related()).files, quick.files);
  const first = await planTests({ root, mode: 'first' });
  assert.ok(first.files.length > 0 && first.remaining.length > 0);
  assert.deepEqual(first.files.concat(first.remaining).sort(), [...quick.files].sort());
  write('new file.mjs');
  git('add', 'new file.mjs');
  write('test/other.test.mjs', 'export {};');
  rmSync(join(root, 'test/fresh-env-e2e.test.mjs'));
  write('中文.mjs');
  assert.deepEqual(gitChanges(root).sort(), [
    'new file.mjs', 'test/fresh-env-e2e.test.mjs', 'test/other.test.mjs', '中文.mjs'
  ]);
});

test('T2 专项模式单跑离线回放与旧迁移，日常 related 自动剥离但直触专项源时照常命中', async t => {
  const { root, write, related } = fixture(t);
  write('src/core/shared.mjs', 'export const ok = true;');
  write('src/core/data-relocation.mjs', "import './shared.mjs'; export const move = () => 1;");
  write('test/regular.test.mjs', "import '../src/core/shared.mjs';");
  write('test/w2b-replay.test.mjs', "import '../src/core/shared.mjs';");
  write('test/legacy-db-relocation.test.mjs', "import '../src/core/data-relocation.mjs';");

  // t2 模式只选存在的 T2 专项
  const t2Plan = await planTests({ root, mode: 't2' });
  assert.deepEqual(t2Plan.files, ['test/legacy-db-relocation.test.mjs', 'test/w2b-replay.test.mjs']);
  assert.ok(t2Specialties.includes('test/w2b-replay.test.mjs'));

  // 改动普通共享模块：剥离间接牵连的 T2 专项，仅保留常驻测试
  const regularPlan = await related('src/core/shared.mjs');
  assert.deepEqual(regularPlan.files, ['test/regular.test.mjs']);
  assert.deepEqual(regularPlan.excludedT2, ['test/legacy-db-relocation.test.mjs', 'test/w2b-replay.test.mjs']);
  assert.match(regularPlan.reason, /已剥离 2 份 T2 专项/);

  // 直接改动迁移模块：照常命中对应的旧迁移专项（不漏测）
  const migPlan = await related('src/core/data-relocation.mjs');
  assert.deepEqual(migPlan.files, ['test/legacy-db-relocation.test.mjs']);
  assert.deepEqual(migPlan.excludedT2, []);

  // 显式指定 T2 测试文件：照常运行
  const explicitT2 = await related('test/w2b-replay.test.mjs');
  assert.deepEqual(explicitT2.files, ['test/w2b-replay.test.mjs']);

  // 反向边界 1：改动模块仅被 T2 测试引用且不在 t2DirectSources 内时，兜底保留防空跑
  write('src/core/t2-only-helper.mjs', 'export const v = 1;');
  write('test/w2b-replay.test.mjs', "import '../src/core/shared.mjs'; import '../src/core/t2-only-helper.mjs';");
  const t2OnlyPlan = await related('src/core/t2-only-helper.mjs');
  assert.deepEqual(t2OnlyPlan.files, ['test/w2b-replay.test.mjs']);
  assert.deepEqual(t2OnlyPlan.excludedT2, []);

  // 反向边界 2：混合改动（迁移模块 + 普通共享模块），保留命中的迁移 T2 并剥离无关回放 T2
  const mixedPlan = await related('src/core/shared.mjs', 'src/core/data-relocation.mjs');
  assert.deepEqual(mixedPlan.files, ['test/legacy-db-relocation.test.mjs', 'test/regular.test.mjs']);
  assert.deepEqual(mixedPlan.excludedT2, ['test/w2b-replay.test.mjs']);
});

test('T2 模式在缺失全部专项文件时拒绝空跑假绿（非零退出）', t => {
  const { root } = fixture(t);
  const script = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [script, '--t2'], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /未匹配到任何可执行测试文件/);
});

test('同并发档校准样本优先于跨档或旧高并发失真记录，动态重任务池自动限流慢文件', () => {
  const mixed = [
    { success: false, workers: 6, files: { 'test/fleet-view.test.mjs': 100 } },
    { success: true, workers: 6, files: { 'test/fleet-view.test.mjs': 2_500 } },
    { success: true, workers: 12, files: { 'test/fleet-view.test.mjs': 4_000, 'test/linux-only.test.mjs': 3_000 } },
    { success: true, workers: 16, files: { 'test/fleet-view.test.mjs': 91_000, 'test/old-only.test.mjs': 8_000 } },
    { success: true, workers: 0, files: { 'test/fleet-view.test.mjs': 99_000 } },
    { success: true, workers: NaN, files: { 'test/fleet-view.test.mjs': 98_000 } },
    { success: true, files: { 'test/fleet-view.test.mjs': 88_000 } }
  ];
  const estWin = estimates(mixed, { targetWorkers: 6 });
  assert.equal(estWin.get('test/fleet-view.test.mjs'), 2_500, '目标并发 6 时应精准匹配 workers=6 样本且忽略失败记录');
  assert.equal(estWin.get('test/old-only.test.mjs'), 8_000, '缺同档样本时平滑回退旧样本');
  const estLinux = estimates(mixed, { targetWorkers: 12 });
  assert.equal(estLinux.get('test/fleet-view.test.mjs'), 4_000, '非 Windows 目标并发 12 时不被旧低并发 6 遮蔽');

  if (workers > 1) {
    const batch = ['test/slow-dynamic.test.mjs', 'test/fast-a.test.mjs', 'test/fast-b.test.mjs', 'test/fast-c.test.mjs'];
    const queues = pools(batch, new Map([['test/slow-dynamic.test.mjs', 30_000], ['test/fast-a.test.mjs', 500]]));
    assert.ok(queues[0].files.includes('test/slow-dynamic.test.mjs'), '历史耗时 >= 25s 的文件应自动归入重任务限流池');

    // 防过载回归：即使 40 份文件历史均被旧高并发污染为 >= 25s，重池也不得无界膨胀导致普通池饿死空转
    const inflated = Array.from({ length: 40 }, (_, i) => `test/inflated-${i}.test.mjs`);
    const light = Array.from({ length: 40 }, (_, i) => `test/light-${i}.test.mjs`);
    const bloatedHistory = new Map([
      ...inflated.map(f => [f, 40_000]),
      ...light.map(f => [f, 2_000])
    ]);
    const balancedQueues = pools([...inflated, ...light], bloatedHistory);
    assert.equal(balancedQueues.length, 2);
    const heavyWork = balancedQueues[0].files.reduce((s, f) => s + bloatedHistory.get(f), 0);
    const totalWork = [...bloatedHistory.values()].reduce((s, n) => s + n, 0);
    assert.ok(heavyWork <= totalWork * (balancedQueues[0].concurrency / workers) + 40_000, '重池工作量必须受槽位占比配额约束');
    assert.ok(balancedQueues[1].files.length > light.length, '超配额慢文件应留给普通池分摊');
  }
});
