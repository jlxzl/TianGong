import test from 'node:test';
import assert from 'node:assert/strict';
import { commandSkipped } from '../src/core/tool-result.mjs';
import { parseTestReport, MAX_TEST_REPORT_BYTES } from '../src/core/test-results.mjs';

// 中文终态来自脱敏回执；Node spec、事件与 JUnit 取自隔离运行的 node:test。
const spec = `✔ sample (0.5152ms)
﹣ ignore (0.0889ms) # SKIP
✔ wait (0.0606ms) # TODO
ℹ tests 3
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 1
ℹ duration_ms 6.0596`;
const green = 'ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0';
const zh = '已通过! - 失败: 0，通过: 2，已跳过: 0，总计: 2，持续时间: 14 ms - sample.dll (net8.0)';
const en = 'Passed!  - Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 14 ms - sample.dll (net8.0)';
const pass = { type: 'test:pass', data: { name: 'sample', details: { duration_ms: 0.5213, type: 'test' } } };
const counts = { tests: 1, failed: 0, passed: 1, cancelled: 0, skipped: 0, todo: 0 };
const summary = { type: 'test:summary', data: { success: true, counts } };
const ndjson = rows => rows.map(row => JSON.stringify(row)).join('\n');
const skippedZh = '已通过! - 失败数: 0，通过数: 2，跳过数: 122，总数: 124';
const failedEn = 'Failed! - Failed: 1, Passed: 1, Skipped: 0, Total: 2';
const receipt = output => 'Command exited with code 0.\n\nCommand output:\n' + output;

for (const [name, body, expected] of [
  ['既有回执', '1 skipped', true], ['旧英文', 'skipped=2', true], ['旧待定', '2 pending', true],
  ['中文跳过数', '跳过数: 122', true], ['中文已跳过', '已跳过: 10', true], ['全角', '跳过数： 12', true],
  ['零跳过', '跳过数: 0，已跳过: 0', false], ['中文批次', skippedZh, true], ['英文批次失败', failedEn, true],
  ['Node 跳过', spec, true], ['Node 取消', green.replace('pass 1', 'pass 0').replace('cancelled 0', 'cancelled 1'), true],
  ['Node 完整', green, false], ['JSON 失败', JSON.stringify({ ...summary, data: { success: false, counts } }), true],
  ['前批失败', failedEn + '\n' + en, true], ['长回执末尾失败', 'log\n'.repeat(30000) + failedEn, true],
  ['普通命令', 'build completed\nfailed: 0, passed: 0\n通过', false], ['普通对象', '{"total":0,"failed":1,"passed":0}', false],
  ['超长普通命令', 'z'.repeat(9 * 1024 * 1024), false], ['单项事件', JSON.stringify(pass), false],
  ['单项日志', '✔ sample (0.5152ms)', false], ['单项计时', '  Passed sample [1 ms]', false],
  ['非测试 XML', '<project><testsuite/></project>', false], ['普通标题', '# tests 2\nREADME', false],
  ['非测试计数', '启用: 0，成功: 1，失败: 0，已跳过: 0', false], ['独立跳过不能被后批覆盖', '1 skipped\n' + en, true],
  ['不完整测试终态', 'Test Run Successful.', true], ['单项数字开头', '  已跳过 123sample [1 ms]', false],
  ['截断 JSON 汇总', '{"type":"test:summary","data":{', true],
  ['不可信 XML 终态', '<!DOCTYPE testsuite><testsuite tests="1"><testcase name="sample"/></testsuite>', true],
  ['JUnit 状态冲突', '<testsuite tests="1"><testcase name="a" result="suppressed" status="run"/></testsuite>', true]
]) {
  test(`命令新旧对照：${name}`, () => assert.equal(commandSkipped(receipt(body)), expected));
}

const trx = `<?xml version="1.0" encoding="utf-8"?>
<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results><UnitTestResult testName="sample &amp; &#x4F8B;" duration="00:00:01.0030000" outcome="Passed"/></Results>
  <ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0" timeout="0" notExecuted="0" /></ResultSummary>
</TestRun>`;
const junit = `<?xml version="1.0"?><testsuites tests="2">
  <testsuite tests='1' errors='0' failures='0'><testcase name='one' time='0.012'/></testsuite>
  <testsuite tests='1'><testcase name='two'><system-out><![CDATA[<failure/>]]></system-out></testcase></testsuite>
  <!-- <testcase name="other"/> -->
</testsuites>`;

test('TRX、JUnit：名称、时间、嵌套计数和日志隔离', () => {
  const a = parseTestReport(trx, 'trx');
  assert.equal(a.ok, true);
  assert.deepEqual(a.cases, [{ name: 'sample & 例', status: 'passed', durationMs: 1003 }]);
  const b = parseTestReport(junit, 'junit');
  assert.equal(b.ok, true);
  assert.equal(b.total, 2);
  assert.deepEqual(b.cases.map(c => c.durationMs), [12, null]);
  assert.equal(parseTestReport(junit.replace('<system-out>', '<skipped/><system-out>')).skipped, 1);
  assert.equal(parseTestReport(trx.replace('"Passed"', '"NotExecuted"')).skipped, 1);
});

test('Node JSON/NDJSON：事件、文件汇总不重复计数，保留单项耗时', () => {
  const file = { type: 'test:summary', data: { ...summary.data, file: 'a.test.mjs' } };
  for (const data of [JSON.stringify(summary), JSON.stringify([pass, file, summary]), ndjson([pass, file, summary])]) {
    const report = parseTestReport(receipt(data));
    assert.equal(report.ok, true, report.reason);
    assert.equal(report.total, 1);
  }
  assert.deepEqual(parseTestReport(ndjson([pass, summary]), 'ndjson').cases, [{ name: 'sample', durationMs: 0.5213, status: 'passed' }]);
  const skipped = { ...pass, data: { ...pass.data, skip: true } };
  assert.equal(parseTestReport(ndjson([skipped, summary])).ok, false);
  assert.equal(parseTestReport(ndjson([file])).ok, false);
  assert.equal(parseTestReport(ndjson([summary, summary])).total, 2);
  assert.equal(parseTestReport(ndjson([summary, pass])).ok, false);
});

test('Node spec：明细与汇总核对，忽略套件本身，按批累加不重复统计总计', () => {
  const parsed = parseTestReport(spec);
  assert.deepEqual(parsed.cases.map(c => c.status), ['passed', 'skipped', 'pending']);
  assert.deepEqual([parsed.total, parsed.passed, parsed.skipped, parsed.pending], [3, 1, 1, 1]);
  const nested = '▶ suite\n  ✔ sample (0.4929ms)\n✔ suite (1.7597ms)\n' + green.replace('suites 0', 'suites 1');
  assert.equal(parseTestReport(nested).ok, true);
  const batches = `${green}\n${green}\n[TianGong test] 合计 2 条，通过 2，失败 0，取消 0，跳过 0，待办 0，耗时 0.1 秒`;
  assert.equal(parseTestReport(batches).ok, true);
  assert.equal(parseTestReport(batches).total, 2);
  assert.equal(parseTestReport(batches.replace('合计 2', '合计 3')).ok, false);
  assert.equal(parseTestReport('✖ sample (1ms)\n' + green).ok, false);
});

test('dotnet：中英文、ANSI、宿主头、多程序集和详细输出', () => {
  const many = parseTestReport(receipt(`\x1b[32m${en}\x1b[0m\r\n${zh}`));
  assert.equal(many.ok, true);
  assert.equal(many.total, 4);
  assert.equal(parseTestReport(skippedZh).skipped, 122);
  assert.equal(parseTestReport('Test Run Successful.\nTotal tests: 1\n     Passed: 1\n Total time: 1.012 seconds').ok, true);
  assert.equal(parseTestReport('测试摘要: 总计: 2, 失败: 0, 成功: 2, 已跳过: 0, 持续时间: 0.8 秒').ok, true);
  assert.equal(parseTestReport(en + '\nTest Run Aborted.').ok, false);
  assert.equal(parseTestReport(en + '\n' + failedEn).failed, 1);
});

test('dotnet normal：中英文明细只作诊断，不代替终态或要求长日志保留每个明细', () => {
  const rows = '  已通过 Sample.Method [4 m 49 s]\r\n  已跳过 Sample.Other [1 ms]\r\n  Passed Sample.Quick [< 1 ms]\r\n';
  for (const line of rows.trim().split('\r\n')) {
    assert.equal(parseTestReport(line).recognized, false);
    assert.equal(commandSkipped(receipt(line)), false);
  }
  const normal = parseTestReport(rows + '测试总数: 416\n 通过数: 415\n 跳过数: 1\n 总时间: 1.23 分钟');
  assert.equal(normal.ok, false);
  assert.equal(normal.total, 416);
  assert.deepEqual(normal.cases, [
    { name: 'Sample.Method', durationMs: 289000, status: 'passed' },
    { name: 'Sample.Other', durationMs: 1, status: 'skipped' },
    { name: 'Sample.Quick', durationMs: 1, status: 'passed' }
  ]);
  assert.equal(parseTestReport('  Passed Sample.Method [1.5 s]\n' + en).ok, true);
  assert.equal(parseTestReport('  已通过 Sample.Method [4 m 49 s]\n' + zh).ok, true);
  assert.equal(parseTestReport('  Failed Sample.Method [1 s]\n' + en).ok, false);
});

test('不允许不完整、冲突、超时、无测试、非安全计数或失败被后批覆盖', () => {
  for (const data of [green.replace('tests 1', 'tests 0'), green.replace('tests 1', 'tests 2'), green.replace('ℹ todo 0', ''),
    green.replace('tests 1', 'tests 9007199254740992'), green.replace('pass 1', 'pass 0').replace('todo 0', 'todo 1') + '\n' + green,
    zh.replace('总计: 2', '总计: 3'), zh.replace('总计: 2', '超时: 1，总计: 2'), en.replaceAll('2', '0'), 'No test is available in sample.dll.',
    ndjson([{ type: 'test:summary', data: { success: false, counts } }, summary]), JSON.stringify({ type: 'test:summary', data: {} }),
    trx.replace('timeout="0"', 'timeout="1"'), trx.replace('Completed', 'Failed'), trx.replace('"Passed"', '"Timeout"'),
    trx.replace('total="1"', 'total="2"'), trx.replace(/<ResultSummary.*<\/ResultSummary>/, ''),
    junit.replace('tests="2"', 'tests="1"'), junit.replace("failures='0'", "failures='1'"), junit.replace('<system-out>', '<error/><system-out>'),
    '<testsuite tests="0"/>', '<testsuite tests="1"/>', '<testsuite><testcase name="one"><failure/></testcase></testsuite>']) {
    const r = parseTestReport(data);
    assert.equal(r.recognized, true, data);
    assert.equal(r.ok, false, data);
    assert.ok(r.reason);
    assert.equal(commandSkipped(data, r), true, data);
  }
});

test('不可信 XML、截断 JSON、格式不匹配及超大输入安全拒绝', () => {
  for (const data of [junit + junit, junit.slice(0, -2), '<!DOCTYPE testsuite [<!ENTITY x SYSTEM "file:///dummy">]><testsuite><testcase name="&x;"/></testsuite>',
    '<testsuite><testcase name="&unknown;"/></testsuite>', '<testsuite>'.repeat(80) + '</testsuite>'.repeat(80),
    junit.replace('tests="2"', 'tests="2" tests="3"'), ndjson([summary]) + '\n{', '字'.repeat(Math.ceil(MAX_TEST_REPORT_BYTES / 3))]) {
    assert.equal(parseTestReport(data).ok, false);
  }
  assert.equal(parseTestReport(trx, 'junit').ok, false);
  assert.equal(parseTestReport(zh, 'node-spec').ok, false);
  assert.equal(parseTestReport(JSON.stringify(pass)).recognized, false);
  assert.equal(parseTestReport('✔ sample (0.125ms)').recognized, false);
});
