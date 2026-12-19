import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { planVerification } from '../src/core/verification-plan.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

function fixture(t, files) {
  const base = mkdtempSync(join(tmpdir(), 'verification-plan-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'repo');
  mkdirSync(workspaceRoot);
  for (const [file, text] of Object.entries(files)) {
    const path = join(workspaceRoot, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
  }
  return { base, workspaceRoot, plan: (paths, history) => planVerification({ workspaceRoot, paths, history }) };
}

const nodeFiles = {
  'packages/a/src/index.ts': 'export const add = (a,b) => a + b;',
  'packages/b/src/public.ts': `export { add } from '../../a/src'; import './cycle.js';`,
  'packages/b/src/cycle.ts': `import './public.js';`,
  'packages/b/checks/math.test.ts': `import { add } from '../src/public.js';`,
  'test/import.spec.mjs': `await import('../packages/b/src/cycle.ts');`,
  'test/unit.test.cjs': `const lib = require('../packages/a/src');`,
  'test/other.test.mjs': 'test("other", () => {})'
};

test('Node：目录入口、再导出、环、TS 输出名、字面量动态导入和 require 反查并去重', t => {
  const { plan } = fixture(t, nodeFiles);
  const result = plan(['packages\\a\\src\\index.ts', './packages/a/src/index.ts']);
  assert.equal(result.fallback, false);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.impacted, ['packages/b/checks/math.test.ts', 'test/import.spec.mjs', 'test/unit.test.cjs']);
  assert.deepEqual(result.firstRound, result.impacted);
  assert.deepEqual(result.requiredLater, []);
  assert.deepEqual(result.levels.map(({ level, budgetMs }) => [level, budgetMs]),
    [['L0', 5000], ['L1', 30000], ['L2', 120000], ['L3', 300000], ['L4', 600000], ['L5', null]]);
  assert.equal(result.levels[4].files.length, 4);
  assert.deepEqual(plan(['test/other.test.mjs']).impacted, ['test/other.test.mjs']);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('Node：动态入口扩围到其间接使用方；动态入口孤立或源码本身缺映射时全量', t => {
  const { plan, workspaceRoot } = fixture(t, {
    ...nodeFiles,
    'loader.js': `await import('./impl/' + choice);`,
    'test/plugin.test.mjs': `import '../loader.js';`,
    'test/dynamic.test.mjs': 'require(name)',
    'test/template.test.mjs': 'import(`../${part}`)',
    'orphan.ts': 'export const orphan = true;'
  });
  const result = plan(['packages/a/src/index.ts']);
  assert.equal(result.fallback, false);
  assert.match(result.reasons.join(''), /动态/);
  for (const file of ['test/plugin.test.mjs', 'test/dynamic.test.mjs', 'test/template.test.mjs']) assert.ok(result.impacted.includes(file));
  assert.ok(!result.impacted.includes('test/other.test.mjs'));
  assert.equal(plan(['orphan.ts']).fallback, true);
  writeFileSync(join(workspaceRoot, 'unknown.ts'), 'import(moduleName)');
  assert.equal(plan(['packages/a/src/index.ts']).fallback, true);
});

test('产物桥接：通过 URL 读取的入口计入关联；测试启动脚本、参考项目和产物不混入全量', t => {
  const { plan } = fixture(t, {
    'scripts/test.mjs': 'void 0;',
    'bridge/main.mjs': `import '../dist/plugin.mjs'`,
    'dist/plugin.mjs': 'void 0;',
    'references/sample/other.test.js': 'test("external", fn)',
    'test/bridge.test.mjs': `const entry = new URL('../bridge/main.mjs', import.meta.url);`,
    'test/other.test.mjs': 'test("other", fn)'
  });
  const result = plan(['bridge/main.mjs']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.impacted, ['test/bridge.test.mjs']);
  assert.deepEqual(result.levels[4].files, ['test/bridge.test.mjs', 'test/other.test.mjs']);
});

test('任一删除、越界、未映射、全局配置或空输入均不能以局部命中代替完整回归', t => {
  const { plan } = fixture(t, { ...nodeFiles, 'docs/note.md': '', 'packages/b/package.json': '{}', 'Directory.Build.props': '' });
  for (const change of ['missing.js', 'test/../test/unit.test.cjs', '/absolute', 'F:\\other.js', 'docs/note.md', 'packages/b/package.json', 'Directory.Build.props']) {
    const result = plan(['test/unit.test.cjs', change]);
    assert.equal(result.fallback, true, change);
    assert.deepEqual(result.impacted, result.levels[4].files);
    assert.ok(result.reasons.length);
  }
  assert.equal(plan([]).fallback, true);
});

test('.NET：最近项目与跨层 ProjectReference、命名空间和同名测试路径可分别补充映射', t => {
  const { plan } = fixture(t, {
    'src/Domain/Domain.csproj': '<Project/>',
    'src/Domain/Model/Parcel.cs': 'namespace Demo.Model; public record Parcel();',
    'src/App/App.csproj': '<Project><ProjectReference Include="..\\Domain\\Domain.csproj" /></Project>',
    'test/App/App.Tests.csproj': `<Project><ProjectReference\n Include='../../src/App/App.csproj' /></Project>`,
    'test/App/Order.cs': '[Fact] public void Check() {}',
    'test/App/Sub/Other.csproj': '<Project/>',
    'test/App/Sub/OtherTests.cs': '[Test] public void Other() {}',
    'test/Loose/Policy.cs': 'using Demo.Model; [TestMethod] public void Policy() {}',
    'test/Loose/ParcelTests.cs': 'class ParcelTests {}',
    'test/Loose/NoMatchTests.cs': 'class NoMatchTests {}'
  });
  const result = plan(['src/Domain/Model/Parcel.cs']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.impacted, ['test/App/Order.cs', 'test/Loose/ParcelTests.cs', 'test/Loose/Policy.cs']);
  assert.equal(plan(['src/App/App.csproj']).fallback, true);
});

test('分级：代码识别混合快慢、数据库、Serial、跨模块和集成契约，均为后续必跑', t => {
  const { plan } = fixture(t, {
    'test/QuickTests.cs': '[Fact] void Fast() {}',
    'test/RuleTests.cs': '[Fact] void A() {} [Theory] async Task B() { await Task.Delay(3000); }',
    'test/StateTests.cs': '[Fact] void Check() { var db = new SqlSugarClient(); }',
    'test/StoreTests.cs': '[Trait("Category", "DB")] [Fact] void Check() {}',
    'test/OrderTests.cs': '[Collection("Serial")] [Fact] void Check() {}',
    'test/service.contract.test.ts': 'it("service", fn);',
    'test/host.test.mjs': `import { spawn } from 'node:child_process';`,
    'test/other.test.mjs': 'test("quick", fn); test("slow", () => setTimeout(done, 2000));',
    'test/Single/Verify.csproj': '<Project/>',
    'test/Single/Properties/AssemblyInfo.cs': '[assembly: CollectionBehavior(DisableTestParallelization = true)]',
    'test/Single/LocalTests.cs': '[Fact] void Local() {}'
  });
  const result = plan(['deleted.cs']);
  assert.deepEqual(result.firstRound, ['test/QuickTests.cs']);
  assert.equal(result.requiredLater.length, 8);
  const check = (file, level, risk) => {
    const item = result.tests.find(row => row.file === `test/${file}`);
    assert.equal(item.level, level, file);
    assert.ok(item.risks.includes(risk), file);
    assert.ok(result.requiredLater.includes(item.file));
  };
  check('RuleTests.cs', 'L3', 'mixed');
  check('StateTests.cs', 'L2', 'database');
  check('StoreTests.cs', 'L2', 'database');
  check('OrderTests.cs', 'L3', 'serial');
  check('service.contract.test.ts', 'L2', 'integration');
  check('host.test.mjs', 'L3', 'cross-module');
  check('other.test.mjs', 'L3', 'mixed');
  check('Single/LocalTests.cs', 'L3', 'serial');
});

test('专项：仅触发命中者，完整回归仍包含大数据、性能、灾备和迁移全部测试', t => {
  const { plan } = fixture(t, {
    'src/BackupWriter.cs': 'class BackupWriter {}',
    'test/BackupWriterTests.cs': '[Fact] void Backup() {}',
    'test/RecoveryTests.cs': '[Fact] void AfterFailover() {}',
    'test/ScaleTests.cs': '[Fact] void Load() { var ids = Enumerable.Range(0, 1_000_000); }',
    'test/SourceTests.cs': '[Fact] void Full81221Database_Export() {}',
    'test/SpeedTests.cs': '[Benchmark] void Compare() {}',
    'test/VersionTests.cs': '[Fact] void Upgrade() { db.Migrate(); }',
    'test/UnitTests.cs': '[Fact] void Pass() {}'
  });
  const result = plan(['src/BackupWriter.cs']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.specialties, [{ risk: 'disaster', files: ['test/BackupWriterTests.cs', 'test/RecoveryTests.cs'] }]);
  assert.deepEqual(result.requiredLater, result.levels[5].files);
  assert.equal(result.levels[4].files.length, 7);
  assert.deepEqual(plan(['test/UnitTests.cs']).levels[5].files, []);
  const all = plan([]);
  assert.deepEqual(all.specialties.map(item => item.risk), ['large-data', 'performance', 'disaster', 'migration']);
  assert.equal(all.levels[5].files.length, 6);
  assert.ok(all.specialties[0].files.includes('test/SourceTests.cs'));
  assert.deepEqual(all.firstRound, ['test/UnitTests.cs']);
});

test('历史耗时只影响调度：取同文件慢值、过滤无效值，首轮预算外仍需执行', t => {
  const files = Array.from({ length: 8 }, (_, i) => `test/x${i}.test.mjs`);
  const { plan } = fixture(t, Object.fromEntries(files.map(file => [file, 'test("ok", fn)'])));
  const result = plan(files, [
    ...files.map(file => ({ file, durationMs: 8000 })), { file: 'test\\x0.test.mjs', durationMs: 42000 },
    { file: files[0], durationMs: 12 }, { file: files[1], durationMs: -1 }, { file: files[1], durationMs: Infinity }, null
  ]);
  assert.equal(result.tests[0].durationMs, 42000);
  assert.ok(result.tests[0].risks.includes('slow'));
  assert.equal(result.tests[1].durationMs, 8000);
  assert.deepEqual(result.firstRound, files.slice(1, 4));
  assert.deepEqual([...result.firstRound, ...result.requiredLater].sort(), files);
});

test('不执行仓库代码，不访问凭据、外部导入、忽略目录或越界输入；不回传源码', t => {
  const { plan, base, workspaceRoot } = fixture(t, {
    'test/source.test.cjs': `require('node:fs').writeFileSync(__dirname + '/flag', 'unsafe'); require('../../outside.cjs');`,
    'test/local.test.mjs': 'throw new Error("DO_NOT_RETURN")',
    'node_modules/dep/spare.test.js': 'test("dep", fn)',
    '.env': 'DO_NOT_RETURN', 'credentials.js': 'DO_NOT_RETURN', '.ssh/key.mjs': 'DO_NOT_RETURN',
    'secrets/token.test.js': 'DO_NOT_RETURN', 'appsettings.json': 'DO_NOT_RETURN'
  });
  const outside = join(base, 'outside.cjs');
  writeFileSync(outside, 'DO_NOT_RETURN');
  const spy = spyFsPaths([outside, ...['.env', '.ssh', 'credentials.js', 'secrets', 'appsettings.json', 'node_modules'].map(file => join(workspaceRoot, file))]);
  let result;
  try { result = plan(['../outside.cjs', '.env', 'test/source.test.cjs']); }
  finally { spy.restore(); }
  assert.deepEqual(spy.calls, []);
  assert.equal(existsSync(join(workspaceRoot, 'test', 'flag')), false);
  assert.deepEqual(result.impacted, ['test/local.test.mjs', 'test/source.test.cjs']);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_RETURN|outside\.cjs/);
});

test('目录链接、文件硬链接和链接工作区均不可遍历，无法确保清单完整时必须显式告知', t => {
  const { plan, base, workspaceRoot } = fixture(t, { 'test/safe.test.js': 'test("ok", fn);' });
  const other = join(base, 'elsewhere');
  mkdirSync(other);
  writeFileSync(join(other, 'extern.test.js'), 'test("outside", fn)');
  linkSync(join(other, 'extern.test.js'), join(workspaceRoot, 'hard.test.js'));
  symlinkSync(other, join(workspaceRoot, 'linked'), 'junction');
  const result = plan(['test/safe.test.js']);
  assert.equal(result.fallback, true);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.impacted, ['test/safe.test.js']);
  assert.deepEqual(planVerification({ workspaceRoot: join(workspaceRoot, 'linked'), paths: [] }).tests, []);
});

test('扫描上限：超深目录和过大源码不计为已覆盖，空仓及无效根不抛异常', t => {
  const { plan } = fixture(t, {
    ['x/'.repeat(26) + 'deep.test.ts']: '', 'large.test.js': ' '.repeat(1024 * 1024 + 1), 'ok.test.js': 'test("ok", fn)'
  });
  const result = plan(['ok.test.js']);
  assert.equal(result.incomplete, true);
  assert.equal(result.fallback, true);
  assert.match(result.reasons.join(''), /深度/);
  assert.match(result.reasons.join(''), /大小/);
  assert.deepEqual(result.impacted, ['ok.test.js']);
  assert.equal(fixture(t, {}).plan([]).incomplete, true);
  assert.equal(planVerification({ workspaceRoot: '.', paths: [] }).incomplete, true);
});
