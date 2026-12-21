import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { loadTestTiers, matchTestTiersForPaths, resolveTestTiersPath } from '../src/core/test-tiers.mjs';
import { auditWorkspaceHygiene, HYGIENE_SEVERITIES } from '../src/core/repo-hygiene-audit.mjs';
import { verificationDiagnostic } from '../src/cli/verification-cli.mjs';
import {
  approveBlueprint,
  computeBlueprintHash,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  reviseBlueprint,
  setBlueprintPaused,
  validateBlueprint
} from '../src/core/blueprint.mjs';
import { checkBlueprintDelivery } from '../src/core/blueprint-evidence.mjs';
import { verificationRuleStamp } from '../src/core/verification-policy.mjs';
import { compileTestCraftSkill } from '../scripts/build-targets.mjs';

function makeTempDir(t, prefix = 'tg-test-craft-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempEnv(t) {
  const dir = makeTempDir(t, 'tg-tc-bp-');
  const opts = { conversationId: 'root' };
  for (const name of ['workspaceRoot', 'appDataDir', 'dataDir']) {
    opts[name] = join(dir, name);
    mkdirSync(opts[name], { recursive: true });
  }
  return opts;
}

const SAMPLE_TIERS = {
  version: 1,
  tiers: {
    t0: {
      command: 'dotnet test libs/Auth/Auth.sln -c Release',
      filterTemplate: 'dotnet test app/App.Tests.csproj --filter FullyQualifiedName~{ClassName}',
      budgetMs: 30000
    },
    t1: {
      command: 'dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"',
      budgetMs: 120000,
      domains: [
        { id: 'backend', paths: ['backend/**'], command: 'dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"', budgetMs: 120000 },
        { id: 'frontend', paths: ['frontend/**'], command: 'pnpm --dir frontend test', budgetMs: 60000 }
      ]
    },
    t2: {
      benchmark: { command: 'dotnet test app/App.sln --filter "Category=Benchmark"', paths: ['backend/Import/**'] },
      migration: { command: 'dotnet test app/App.sln --filter "Category=MigrationDrill"', paths: ['backend/Migrations/**'] }
    },
    t3: {
      entryPoints: ['node ../scripts/e2e.mjs', '/usr/local/bin/app-smoke']
    }
  },
  harness: {
    sharedPool: 'TestSchemaSlotPool',
    isolatedAllowPatterns: ['**/AllowedMigrationTests.cs']
  },
  construction: {
    exemptGlobalSerialPaths: ['**/ExemptBench/**'],
    maxIsolatedSchemaPerFile: 5
  },
  budgets: {
    slowCaseMs: 8000,
    t1MaxMs: 60000
  }
};

test('test-tiers 多级探测顺序、写入默认 docs/、BOM/越界/凭据拦截与路径域匹配', (t) => {
  const root = makeTempDir(t);
  assert.equal(resolveTestTiersPath(root).exists, false);
  assert.equal(resolveTestTiersPath(root, { forWrite: true }).rel, 'docs/test-tiers.json');

  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'test-tiers.json'), JSON.stringify(SAMPLE_TIERS, null, 2), 'utf8');
  const fromDocs = loadTestTiers(root);
  assert.equal(fromDocs.valid, true);
  assert.equal(fromDocs.source, 'docs');
  assert.equal(fromDocs.rel, 'docs/test-tiers.json');
  assert.deepEqual(fromDocs.config.tiers.t3.entryPoints, ['node ../scripts/e2e.mjs', '/usr/local/bin/app-smoke']);

  // 非法版本、空对象与 policy.json 含控制字符路径均安全拦截或回退
  const badRoot = makeTempDir(t, 'tg-tc-bad-');
  mkdirSync(join(badRoot, 'docs'), { recursive: true });
  mkdirSync(join(badRoot, '.tiangong'), { recursive: true });
  writeFileSync(join(badRoot, 'docs', 'test-tiers.json'), JSON.stringify({ version: 99, tiers: { t0: { command: 'npm test' } } }), 'utf8');
  assert.equal(loadTestTiers(badRoot).valid, false);
  writeFileSync(join(badRoot, 'docs', 'test-tiers.json'), '{}', 'utf8');
  assert.equal(loadTestTiers(badRoot).valid, false);
  writeFileSync(join(badRoot, '.tiangong', 'policy.json'), JSON.stringify({ testTiers: 'docs/a\nb.json' }), 'utf8');
  assert.equal(resolveTestTiersPath(badRoot).source, 'docs');

  const matched = matchTestTiersForPaths(fromDocs.config, ['backend/Import/Loader.cs', 'frontend/src/App.vue']);
  assert.deepEqual(matched.t1Domains.map((d) => d.id), ['backend', 'frontend']);
  assert.deepEqual(matched.t2Triggered.map((x) => x.name), ['benchmark']);

  // .tiangong/test-tiers.json 优先于 docs/test-tiers.json
  mkdirSync(join(root, '.tiangong'), { recursive: true });
  writeFileSync(join(root, '.tiangong', 'test-tiers.json'), JSON.stringify({
    version: 1,
    tiers: { t0: { command: 'npm run test:quick' } }
  }), 'utf8');
  const fromTiangong = loadTestTiers(root);
  assert.equal(fromTiangong.valid, true);
  assert.equal(fromTiangong.source, 'tiangong');

  // policy.json 显式路径优先级最高，越界路径被忽略回退
  writeFileSync(join(root, '.tiangong', 'policy.json'), JSON.stringify({ testTiers: '../outside.json' }), 'utf8');
  assert.equal(resolveTestTiersPath(root).source, 'tiangong');

  writeFileSync(join(root, 'docs', 'custom-tiers.json'), JSON.stringify(SAMPLE_TIERS), 'utf8');
  writeFileSync(join(root, '.tiangong', 'policy.json'), JSON.stringify({ testTiers: 'docs/custom-tiers.json' }), 'utf8');
  assert.equal(resolveTestTiersPath(root).source, 'policy');
  assert.equal(resolveTestTiersPath(root).rel, 'docs/custom-tiers.json');

  // 含 UTF-8 BOM 拒绝解析
  writeFileSync(join(root, 'docs', 'custom-tiers.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(SAMPLE_TIERS), 'utf8')]));
  const bomRes = loadTestTiers(root);
  assert.equal(bomRes.valid, false);
  assert.match(bomRes.error, /BOM/);

  // 含明文凭据拒绝解析
  const fakeGhToken = 'ghp_' + '123456789012345678901234567890123456';
  writeFileSync(join(root, 'docs', 'custom-tiers.json'), JSON.stringify({
    version: 1,
    tiers: { t0: { command: `node test.mjs --token ${fakeGhToken}` } }
  }), 'utf8');
  const secretRes = loadTestTiers(root);
  assert.equal(secretRes.valid, false);
});

test('repo-hygiene-audit 精准捕获 5 类测试构造反模式并支持契约豁免且不误报注释/字符串', (t) => {
  const root = makeTempDir(t);
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  mkdirSync(join(root, 'ExemptBench'), { recursive: true });
  writeFileSync(join(root, 'docs', 'test-tiers.json'), JSON.stringify(SAMPLE_TIERS, null, 2), 'utf8');

  // 1) 无 [Fact] 的 Orderer.cs 中藏有全局禁并行 -> BLOCK
  const ordererPath = 'tests/FullDatasetCollectionOrderer.cs';
  writeFileSync(join(root, ordererPath), [
    'using Xunit;',
    '[assembly: CollectionBehavior(DisableTestParallelization = true)]',
    'namespace Demo.Tests { public class Orderer {} }'
  ].join('\n'), 'utf8');

  // 2) 豁免目录内的全局禁并行 -> 放行
  const exemptOrderer = 'ExemptBench/BenchAssembly.cs';
  writeFileSync(join(root, exemptOrderer), '[assembly: CollectionBehavior(DisableTestParallelization = true)]\n', 'utf8');

  // 3) 混写快慢 + 未标专项大数据 + 6 处 isolatedSchema + 无条件 Skip
  const badTestPath = 'tests/BadFeatureTests.cs';
  writeFileSync(join(root, badTestPath), [
    'using Xunit;',
    'namespace Demo.Tests {',
    '  public class BadFeatureTests {',
    '    [Fact] public void FastPureLogic() { var x = 1 + 1; }',
    '    [Fact(Skip = "暂时跳过")] public void SkippedCase() {}',
    '    [Fact] public void Full81221Import_WithOpenpyxl() {',
    '      var a = CreateAsync(isolatedSchema: true);',
    '      var b = CreateAsync(isolatedSchema: true);',
    '      var c = CreateAsync(isolatedSchema: true);',
    '      var d = CreateAsync(isolatedSchema: true);',
    '      var e = CreateAsync(isolatedSchema: true);',
    '      var f = CreateAsync(isolatedSchema: true);',
    '      // openpyxl verify',
    '      Run("openpyxl", 81221);',
    '    }',
    '  }',
    '}'
  ].join('\n'), 'utf8');

  // 4) 已打 Benchmark Trait 且走合法路径的文件 -> 不报 heavy/mixed
  const taggedBench = 'tests/TaggedExportTests.cs';
  writeFileSync(join(root, taggedBench), [
    'using Xunit;',
    '[Trait("Category", "Benchmark")]',
    'public class TaggedExportTests {',
    '  [Fact] public void Full81221Dataset() { var rows = 81221; }',
    '}'
  ].join('\n'), 'utf8');

  // 5) 允许的迁移测试 + 普通 JS 字符串提及 DisableTestParallelization -> 零误报
  const allowedMig = 'tests/AllowedMigrationTests.cs';
  writeFileSync(join(root, allowedMig), [
    'using Xunit;',
    'public class AllowedMigrationTests {',
    '  [Fact] public void Mig() {',
    '    var a = Create(isolatedSchema: true); var b = Create(isolatedSchema: true);',
    '    var c = Create(isolatedSchema: true); var d = Create(isolatedSchema: true);',
    '    var e = Create(isolatedSchema: true); var f = Create(isolatedSchema: true);',
    '  }',
    '}'
  ].join('\n'), 'utf8');

  const safeJsTest = 'tests/safe.test.mjs';
  writeFileSync(join(root, safeJsTest), [
    "import test from 'node:test';",
    "// test.skip('commented out')",
    "test('mentions cs attribute in string', () => {",
    "  const sample = '[assembly: CollectionBehavior(DisableTestParallelization = true)]';",
    '  if (!sample) throw new Error();',
    '});'
  ].join('\n'), 'utf8');

  // 6) vitest.config.mts 全局禁并行、JS test.skip、注释 // @slow 不应屏蔽 heavy 检测、纯快例不误报 mixed
  const vitestMts = 'vitest.config.mts';
  writeFileSync(join(root, vitestMts), 'export default { test: { fileParallelism: false } };\n', 'utf8');

  const jsSkipAndCommented = 'tests/comment-bypass.test.mjs';
  writeFileSync(join(root, jsSkipAndCommented), [
    "import test from 'node:test';",
    '// @slow',
    "test.skip('skipped', () => {});",
    "test('fast', () => { const a = 1; });",
    "test('heavy', () => { const rows = 81221; const full81221 = rows; });"
  ].join('\n'), 'utf8');

  const pureFastOnly = 'tests/pure-fast.test.mjs';
  writeFileSync(join(root, pureFastOnly), [
    "import test from 'node:test';",
    "test('a', () => 1 + 1);",
    "test('b', () => { const pad = 'x'.repeat(65537); const pid = 777778; const len = 100; const ok = pad.length <= 70000 && pid <= 777779 && len < 65536; return ok; });"
  ].join('\n'), 'utf8');

  const realLoopHeavy = 'tests/loop-heavy.test.mjs';
  writeFileSync(join(root, realLoopHeavy), [
    "import test from 'node:test';",
    "test('fast', () => 1 + 1);",
    "test('big loop', () => { let s = 0; for (let i = 0; i < 50_000; i++) s += i; return s; });"
  ].join('\n'), 'utf8');

  const whileAndCountHeavy = 'tests/while-count-heavy.test.mjs';
  writeFileSync(join(root, whileAndCountHeavy), [
    "import test from 'node:test';",
    "test('while loop', () => { let n = 0; while (n < 50_000) n++; return n; });"
  ].join('\n'), 'utf8');

  const multilineForHeavy = 'tests/multiline-for-heavy.test.mjs';
  writeFileSync(join(root, multilineForHeavy), [
    "import test from 'node:test';",
    "test('multiline for', () => {",
    '  for (',
    '    let i = 0;',
    '    i < 50_000;',
    '    i++',
    '  ) {}',
    '});'
  ].join('\n'), 'utf8');

  const countParamHeavy = 'tests/count-param-heavy.test.mjs';
  writeFileSync(join(root, countParamHeavy), [
    "import test from 'node:test';",
    "test('seed', () => { const cfg = { count: 50_000 }; return cfg; });"
  ].join('\n'), 'utf8');

  const csRepeatHeavy = 'tests/RepeatHeavyTests.cs';
  writeFileSync(join(root, csRepeatHeavy), [
    'using Xunit;',
    'public class RepeatHeavyTests {',
    '  [Fact] public void Seed() { var xs = System.Linq.Enumerable.Repeat(new Item(1, 2), 50_000); }',
    '}'
  ].join('\n'), 'utf8');

  const report = auditWorkspaceHygiene(
    [ordererPath, exemptOrderer, badTestPath, taggedBench, allowedMig, safeJsTest, vitestMts, jsSkipAndCommented, pureFastOnly, realLoopHeavy, whileAndCountHeavy, multilineForHeavy, countParamHeavy, csRepeatHeavy],
    { workspaceRoot: root, hasRemote: false }
  );

  const byCode = new Map(report.findings.map((f) => [`${f.file}:${f.code}`, f]));
  assert.equal(byCode.get(`${ordererPath}:test_global_serial_lock`)?.severity, HYGIENE_SEVERITIES.BLOCK);
  assert.equal(byCode.get(`${vitestMts}:test_global_serial_lock`)?.severity, HYGIENE_SEVERITIES.BLOCK);
  assert.equal(byCode.has(`${exemptOrderer}:test_global_serial_lock`), false);
  assert.equal(byCode.get(`${badTestPath}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${badTestPath}:test_mixed_fast_slow`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${badTestPath}:test_excessive_isolated_schema`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.match(byCode.get(`${badTestPath}:test_excessive_isolated_schema`).message, /TestSchemaSlotPool/);
  assert.equal(byCode.get(`${badTestPath}:test_unconditional_skip`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${jsSkipAndCommented}:test_unconditional_skip`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${jsSkipAndCommented}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${realLoopHeavy}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${realLoopHeavy}:test_mixed_fast_slow`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${whileAndCountHeavy}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${multilineForHeavy}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${countParamHeavy}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);
  assert.equal(byCode.get(`${csRepeatHeavy}:test_heavy_untagged`)?.severity, HYGIENE_SEVERITIES.WARN);

  assert.equal(byCode.has(`${taggedBench}:test_heavy_untagged`), false);
  assert.equal(byCode.has(`${allowedMig}:test_excessive_isolated_schema`), false);
  assert.equal(report.findings.some((f) => f.file === safeJsTest), false);
  assert.equal(report.findings.some((f) => f.file === pureFastOnly), false);
});

test('verification-cli test-plan 读契约出分档，test-report 触发慢测与超预算退化预警', (t) => {
  const root = makeTempDir(t);
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'backend', 'Import'), { recursive: true });
  writeFileSync(join(root, 'docs', 'test-tiers.json'), JSON.stringify(SAMPLE_TIERS, null, 2), 'utf8');
  writeFileSync(join(root, 'backend', 'Import', 'Loader.js'), 'export const load = () => 1;\n', 'utf8');
  writeFileSync(join(root, 'backend', 'Import', 'Loader.test.js'), "import { load } from './Loader.js';\ntest('ok', () => load());\n", 'utf8');

  const planRes = verificationDiagnostic('test-plan', root, { paths: 'backend/Import/Loader.js', compact: true });
  assert.ok(planRes.data.tiersContract);
  assert.equal(planRes.data.tiersContract.rel, 'docs/test-tiers.json');
  assert.ok(planRes.lines.some((l) => l.includes('项目测试契约（docs/test-tiers.json）')));
  assert.ok(planRes.lines.some((l) => l.includes('命中受影响域 T1：backend')));
  assert.ok(planRes.lines.some((l) => l.includes('命中 T2 专项：benchmark')));
  assert.ok(planRes.lines.some((l) => l.includes('TestSchemaSlotPool')));

  const slowLog = [
    '已通过 SlowSuite.HeavyCaseA [45 s]',
    '已通过 SlowSuite.HeavyCaseB [25 s]',
    '已通过! - 失败: 0，通过: 2，已跳过: 0，总计: 2，持续时间: 1 m 10 s - App.Tests.dll (net10.0)'
  ].join('\n');
  writeFileSync(join(root, 'run.log'), slowLog, 'utf8');
  const repRes = verificationDiagnostic('test-report', root, { file: 'run.log', compact: true });
  assert.equal(repRes.data.passed, 2);
  assert.equal(repRes.data.wallDurationMs, 70_000);
  assert.equal(repRes.data.alerts.length, 2);
  assert.ok(repRes.lines.some((l) => l.includes('慢测退化预警')));
  assert.ok(repRes.lines.some((l) => l.includes('回归总耗时超预算')));

  // 并行运行累计用例耗时超过 t1MaxMs（60s）但墙钟仅 25s 时不误报超预算
  const parallelCases = Array.from({ length: 25 }, (_, i) => `已通过 FastSuite.Case${i} [3 s]`);
  writeFileSync(join(root, 'parallel.log'), [
    ...parallelCases,
    '已通过! - 失败: 0，通过: 25，已跳过: 0，总计: 25，持续时间: 25 s - App.Tests.dll (net10.0)'
  ].join('\n'), 'utf8');
  const parRes = verificationDiagnostic('test-report', root, { file: 'parallel.log', compact: true });
  assert.equal(parRes.data.wallDurationMs, 25_000);
  assert.equal(parRes.data.alerts.length, 0);

  // 契约存在但含 BOM 时显式输出解析失败告警而非静默回退
  writeFileSync(join(root, 'docs', 'test-tiers.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(SAMPLE_TIERS), 'utf8')]));
  const brokenPlan = verificationDiagnostic('test-plan', root, { paths: 'backend/Import/Loader.js', compact: true });
  assert.ok(brokenPlan.lines.some((l) => l.includes('项目测试契约解析失败')));
  const brokenReport = verificationDiagnostic('test-report', root, { file: 'parallel.log', compact: true });
  assert.ok(brokenReport.lines.some((l) => l.includes('项目测试契约解析失败')));
});

test('validateBlueprint 拦截同阶段命令分叉、无关域全量与切片越级挂重测；reviseBlueprint 允许暂停收紧未开工命令与阶段回归', (t) => {
  const env = makeTempEnv(t);
  const proof = createBlueprintProof(env);
  mkdirSync(join(env.workspaceRoot, 'docs'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, 'docs', 'test-tiers.json'), JSON.stringify(SAMPLE_TIERS, null, 2), 'utf8');

  const rawBp = {
    version: 3,
    kind: 'engineering',
    acceptanceVersion: 1,
    goal: '验证蓝图测试防呆',
    workspaceRoot: env.workspaceRoot,
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [
      {
        id: 'P1',
        title: '后端阶段',
        stages: {
          freeze: { contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              slices: [
                {
                  id: 'S1',
                  title: '模块1',
                  owner: 'worker-a',
                  tier: 'L1',
                  writeScopes: ['backend/a.cs'],
                  inputs: [],
                  dependsOn: [],
                  requires: [],
                  verifyCmd: 'dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"'
                },
                {
                  id: 'S2',
                  title: '模块2',
                  owner: 'worker-b',
                  tier: 'L2',
                  writeScopes: ['backend/b.cs'],
                  inputs: [],
                  dependsOn: [],
                  requires: [],
                  verifyCmd: 'dotnet test app/App.sln --filter "Category=Benchmark"'
                }
              ]
            }]
          },
          review: { strategy: 'orthogonal', invariants: ['无越权'] },
          verify: { mode: 'live', entryPoints: ['dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"'] },
          land: { regressionCmd: 'dotnet test app/App.sln -c Release' }
        }
      },
      {
        id: 'P2',
        title: '纯前端与文档阶段',
        stages: {
          freeze: { contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              slices: [{
                id: 'S3',
                title: '前端改造',
                owner: 'worker-fe',
                tier: 'L2',
                writeScopes: ['frontend/src/App.vue', 'docs/guide.md'],
                inputs: [],
                dependsOn: [],
                requires: ['landed:P1'],
                verifyCmd: 'pnpm --dir frontend test'
              }]
            }]
          },
          review: { strategy: 'single', invariants: ['前端正常'] },
          verify: { mode: 'live', entryPoints: ['pnpm --dir frontend test'] },
          land: { regressionCmd: 'dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"' }
        }
      }
    ]
  };

  const val = validateBlueprint(rawBp);
  assert.equal(val.ok, true, JSON.stringify(val.errors));
  assert.ok(val.warnings.some((w) => w.includes('字面不同') && w.includes('P1')), JSON.stringify(val.warnings));
  assert.ok(val.warnings.some((w) => w.includes('T1 全量回归命令') && w.includes('S1')), JSON.stringify(val.warnings));
  assert.ok(val.warnings.some((w) => w.includes('T2 重型专项命令') && w.includes('S2')), JSON.stringify(val.warnings));
  assert.ok(val.warnings.some((w) => w.includes('未触及「backend」域') && w.includes('P2')), JSON.stringify(val.warnings));

  // 测试 reviseBlueprint 在暂停态下收紧未开工切片 verifyCmd 与阶段 land.regressionCmd
  const init = initBlueprint(rawBp, proof.opts());
  assert.ok(init.ok, JSON.stringify(init.validation));
  assert.ok(setBlueprintPaused({ ...proof.opts(), paused: true }).ok);
  const current = readBlueprint(init.blueprintPath);

  const revision = {
    base: current.approvalHash,
    reason: '收紧冗余全量回归并消除字面分叉',
    changes: [
      { sliceId: 'S1', verifyCmd: 'dotnet test app/App.Tests.csproj --filter FullyQualifiedName~ModuleA' },
      { phaseId: 'P1', regressionCmd: 'dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"' },
      { phaseId: 'P2', regressionCmd: 'pnpm --dir frontend test' }
    ]
  };
  const preview = reviseBlueprint({ ...proof.opts(), revision, dryRun: true });
  assert.equal(preview.ok, true, preview.message);

  const logDir = join(env.appDataDir, 'brain/root/.system_generated/logs');
  mkdirSync(logDir, { recursive: true });
  appendFileSync(
    join(logDir, 'transcript_full.jsonl'),
    JSON.stringify({
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: `<USER_REQUEST>批准调度修订 ${preview.signature}</USER_REQUEST>`
    }) + '\n'
  );
  const applied = reviseBlueprint({ ...proof.opts(), revision, dryRun: false });
  assert.equal(applied.ok, true, applied.message);

  const updated = readBlueprint(init.blueprintPath);
  assert.equal(updated.phases[0].stages.land.regressionCmd, 'dotnet test app/App.sln -c Release --filter "Category!=RealStack&Category!=Benchmark"');
  assert.equal(updated.phases[1].stages.land.regressionCmd, 'pnpm --dir frontend test');
  assert.equal(updated.phases[0].stages.build.waves[0].slices[0].verifyCmd, 'dotnet test app/App.Tests.csproj --filter FullyQualifiedName~ModuleA');

  // 修订后重跑 validateBlueprint：P1 字面分叉、S1 T1 越级、P2 无关域告警均应清零；含控制字符的 regressionCmd 被拒
  const reVal = validateBlueprint(updated);
  assert.equal(reVal.ok, true);
  assert.equal(reVal.warnings.some((w) => w.includes('字面不同') || w.includes('未触及「backend」域') || w.includes('T1 全量回归命令')), false, JSON.stringify(reVal.warnings));
  const badCtrlRev = reviseBlueprint({
    ...proof.opts(),
    revision: { base: updated.approvalHash, reason: '非法控制字符', changes: [{ phaseId: 'P2', regressionCmd: 'pnpm test\u0000' }] },
    dryRun: true
  });
  assert.equal(badCtrlRev.ok, false);

  // npm run test:quick 与 npm test 不误报同目标分叉；dotnet test -c Release 跳过选项正确识别 .sln；backend/appsettings.json 不误报未触及后端
  const jsAndOptionVal = validateBlueprint({
    version: 3,
    kind: 'engineering',
    acceptanceVersion: 1,
    goal: '边界精确度核验',
    workspaceRoot: env.workspaceRoot,
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: 'JS与配置阶段',
      stages: {
        freeze: { contracts: [] },
        build: {
          waves: [{
            id: 'W1',
            slices: [
              { id: 'J1', title: 'JS切片', owner: 'js-a', tier: 'L2', writeScopes: ['backend/appsettings.json'], inputs: [], dependsOn: [], requires: [], verifyCmd: 'npm run test:quick' },
              { id: 'J2', title: '选项前置sln', owner: 'js-b', tier: 'L2', writeScopes: ['backend/other.cs'], inputs: [], dependsOn: [], requires: [], verifyCmd: 'dotnet test -c Release app/App.sln' }
            ]
          }]
        },
        review: { strategy: 'single', invariants: ['无误报'] },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  });
  assert.equal(jsAndOptionVal.warnings.some((w) => w.includes('字面不同')), false, JSON.stringify(jsAndOptionVal.warnings));
  assert.ok(jsAndOptionVal.warnings.some((w) => w.includes('无过滤的解决方案全量测试') && w.includes('J2')), JSON.stringify(jsAndOptionVal.warnings));
});

test('verificationRuleStamp 按 reads 局部快照计算：改无关前端文件不误废后端回执，改后端或环境文件立即失效', (t) => {
  const env = makeTempEnv(t);
  const proof = createBlueprintProof(env);
  mkdirSync(join(env.workspaceRoot, 'backend'), { recursive: true });
  mkdirSync(join(env.workspaceRoot, 'frontend'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, 'backend', 'auth.cs'), 'public class Auth { public int V => 1; }\n');
  writeFileSync(join(env.workspaceRoot, 'frontend', 'app.vue'), '<template>v1</template>\n');
  writeFileSync(join(env.workspaceRoot, 'runtime.lock'), 'pg18-v1\n');

  const backendCmd = 'dotnet test backend/Auth.sln -c Release';
  const feCmd = 'pnpm --dir frontend test';
  const backendOk = 'Command exited with code 0.\n\nCommand output:\n已通过! - 失败: 0，通过: 3，已跳过: 0，总计: 3，持续时间: 2 s - Auth.Tests.dll (net10.0)';
  const feOk = 'Command exited with code 0.\n\nCommand output:\nℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0';

  const ruleA = {
    command: backendCmd,
    level: 'L2',
    isolated: true,
    expectedTests: 3,
    reads: ['backend/**'],
    resources: ['dotnet:auth'],
    environmentFiles: ['runtime.lock']
  };
  const sliceA = {
    id: 'A',
    title: '后端权限',
    owner: 'be-dev',
    tier: 'L2',
    writeScopes: ['backend/auth.cs'],
    dependsOn: [],
    inputs: [],
    resources: [],
    verifyCmd: backendCmd
  };
  const sliceB = {
    id: 'B',
    title: '前端页面',
    owner: 'fe-dev',
    tier: 'L2',
    writeScopes: ['frontend/app.vue'],
    dependsOn: [],
    inputs: [],
    resources: [],
    verifyCmd: feCmd
  };
  const bpDef = {
    version: 3,
    kind: 'engineering',
    goal: '跨领域局部快照回执复用',
    orchestration: 'swarm',
    envCheck: { checked: true },
    verification: [ruleA],
    requirements: [],
    createdAt: 1,
    phases: [{
      id: 'P1',
      title: '并行阶段',
      stages: {
        freeze: { contracts: [] },
        build: { waves: [{ id: 'W1', slices: [sliceA, sliceB] }] },
        review: { strategy: 'single', invariants: ['无越权'] },
        verify: { mode: 'live', entryPoints: [backendCmd] },
        land: { regressionCmd: backendCmd }
      }
    }]
  };

  const init = initBlueprint(bpDef, proof.opts());
  assert.equal(init.status, 'needs_confirmation', JSON.stringify(init.validation));
  assert.ok(approveBlueprint(proof.opts()).ok);

  const bp1 = readBlueprint(init.blueprintPath);
  const stampBefore = verificationRuleStamp(bp1, ruleA, ['root'], { match: matchPathToScopes });
  assert.ok(stampBefore);

  // 改动无关的 frontend/app.vue 不应改变后端 ruleA 的局部快照指纹
  writeFileSync(join(env.workspaceRoot, 'frontend', 'app.vue'), '<template>v2</template>\n');
  const stampAfterFrontend = verificationRuleStamp(bp1, ruleA, ['root'], { match: matchPathToScopes });
  assert.equal(stampAfterFrontend, stampBefore);

  // 改动 environmentFiles（runtime.lock）也必须立即令后端局部快照指纹失效
  writeFileSync(join(env.workspaceRoot, 'runtime.lock'), 'pg18-v2\n');
  const stampAfterEnv = verificationRuleStamp(bp1, ruleA, ['root'], { match: matchPathToScopes });
  assert.notEqual(stampAfterEnv, stampBefore);
  writeFileSync(join(env.workspaceRoot, 'runtime.lock'), 'pg18-v1\n');

  // 改动 backend/auth.cs 必须立即令后端局部快照指纹失效，随后清理临时手写文件再走标准蓝图端到端复用链
  writeFileSync(join(env.workspaceRoot, 'backend', 'auth.cs'), 'public class Auth { public int V => 2; }\n');
  const stampAfterBackend = verificationRuleStamp(bp1, ruleA, ['root'], { match: matchPathToScopes });
  assert.notEqual(stampAfterBackend, stampBefore);
  rmSync(join(env.workspaceRoot, 'backend', 'auth.cs'), { force: true });
  rmSync(join(env.workspaceRoot, 'frontend', 'app.vue'), { force: true });

  // 端到端链路验证：A 通过验收后，B 改前端并验收，阶段 verify 复用 A 的后端回执而不重跑
  proof.advance({ phaseId: 'P1', stage: 'freeze' });
  proof.accept('A', backendOk);
  proof.accept('B', feOk);
  proof.advance({ phaseId: 'P1', stage: 'review', status: 'in_progress' });
  const bpNow = readBlueprint(init.blueprintPath);
  proof.review(bpNow.phases[0].checkpoint.digest, [sliceA, sliceB]);
  proof.advance({ phaseId: 'P1', stage: 'review' });
  // B 未声明 verification 复用，按规则在阶段检查点后补跑一次轻前端命令；A 声明了局部快照复用，零重跑
  proof.verify(feCmd, feOk);
  const delivery = checkBlueprintDelivery(readBlueprint(init.blueprintPath), readBlueprint(init.blueprintPath).phases[0], 'verify', {
    ...proof.opts(),
    match: matchPathToScopes
  });
  assert.equal(delivery.ok, true, JSON.stringify(delivery));
  assert.deepEqual(delivery.reused, ['A']);
});

test('compileTestCraftSkill 正确输出 Claude 与 Codex 宿主版本且零 AG 专有词', () => {
  const raw = readFileSync('skills/test-craft/SKILL.md', 'utf8');
  const claude = compileTestCraftSkill(raw, 'claude');
  const codex = compileTestCraftSkill(raw, 'codex');

  assert.match(claude, /^name:\s*test-craft\s*$/m);
  assert.match(claude, /dist\/verification-cli\.mjs/);
  assert.equal(claude.includes('dist/blueprint-cli.mjs'), false);
  for (const agOnly of ['charterFiles', 'readingPlan', 'verifyCmd', 'land.regressionCmd', 'verify.entryPoints']) {
    assert.equal(claude.includes(agOnly), false, `Claude 产物不应残留 AG 蓝图词：${agOnly}`);
    assert.equal(codex.includes(agOnly), false, `Codex 产物不应残留 AG 蓝图词：${agOnly}`);
  }

  assert.match(codex, /^name:\s*tiangong-test-craft\s*$/m);
  assert.match(codex, /~\/\.tiangong\/adapters\/codex\/dist\/verification-cli\.mjs/);
  assert.equal(codex.includes('<PLUGIN_ROOT>'), false);
});

test('打包产物 dist/blueprint-cli.mjs 不得副触发 verification-cli 顶层入口', (t) => {
  if (!existsSync('dist/blueprint-cli.mjs')) return;
  const dir = makeTempDir(t, 'tg-bp-bundle-');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'test-tiers.json'), JSON.stringify({
    version: 1,
    tiers: {
      t0: { command: 'npm run test:first' },
      t1: { command: 'npm test' }
    }
  }));
  writeFileSync(join(dir, 'a.js'), 'export const x = 1;\n');
  const out = execFileSync(process.execPath, ['dist/blueprint-cli.mjs', 'test-plan', '--workspace', dir, '--paths', 'a.js', '--compact'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const matches = out.match(/只读选测建议，不代表已执行。/g) || [];
  assert.equal(matches.length, 1, `test-plan 应仅执行一次，实际输出：\n${out}`);
  assert.match(out, /项目测试契约（docs\/test-tiers\.json）/);
  assert.equal(out.includes('不支持的子命令'), false);
});
