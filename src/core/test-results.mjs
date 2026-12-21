import { stripVTControlCharacters } from 'node:util';

export const MAX_TEST_REPORT_BYTES = 8 * 1024 * 1024;
const keys = ['total', 'passed', 'failed', 'skipped', 'cancelled', 'pending'];
const empty = () => ({ total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, pending: 0 });
const result = () => ({ recognized: false, ok: false, ...empty(), reason: '', cases: [] });
const incomplete = '测试汇总不完整';
const mismatch = '测试计数不一致';
const failed = '存在失败、跳过、取消或待办测试';

function number(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) throw Error(incomplete);
  return value;
}

function addCase(out, name, durationMs, status) {
  if (out.cases.length >= 50000) throw Error('测试用例过多');
  if (typeof name !== 'string' || !name.trim()) out.reason ||= incomplete;
  out.cases.push({ name: typeof name === 'string' ? name : '',
    durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? Number(durationMs.toFixed(6)) : null, status });
}

function tally(cases, start = 0) {
  const counts = empty();
  for (let i = start; i < cases.length; i++) {
    counts[cases[i].status]++;
    counts.total++;
  }
  return counts;
}

// 每批独立校验后再累加，不能让末批成功或两批误差相抵掩盖前面的异常。
function batch(out, counts, start) {
  out.recognized = true;
  const actual = start < out.cases.length ? tally(out.cases, start) : null;
  for (const key of keys) {
    const value = number(counts[key]);
    out[key] = number(out[key] + value);
    if (actual && actual[key] !== value) out.reason ||= mismatch;
  }
  if (counts.total !== counts.passed + counts.failed + counts.skipped + counts.cancelled + counts.pending) out.reason ||= mismatch;
  if (!counts.total) out.reason ||= '未运行测试';
  if (counts.total !== counts.passed) out.reason ||= failed;
}

function* jsonRows(text) {
  // 限制极密集的小对象数组；NDJSON 逐行处理，截断行也不能被悄悄忽略。
  let tokens = 0;
  for (const _ of text.matchAll(/[[{,]/g)) if (++tokens > 750000) throw Error('报告结构过大');
  let json;
  try { json = JSON.parse(text); }
  catch {
    for (const [line] of text.matchAll(/[^\r\n]+/g)) if (line.trim()) yield JSON.parse(line);
    return;
  }
  if (Array.isArray(json)) yield* json;
  else yield json;
}

// Node 原生事件流会同时发文件级和全局 summary；文件级只校验，不重复累计。
function parseNode(text, out) {
  let start = 0;
  let files = null;
  let malformed = false;
  for (const row of jsonRows(text)) {
    if (row?.type === 'test:pass' || row?.type === 'test:fail') {
      const data = row.data;
      if (data?.details?.type === 'suite') {
        if (row.type === 'test:fail' || data.skip || data.todo) out.reason ||= failed;
        continue;
      }
      const status = data?.skip ? 'skipped' : data?.todo ? 'pending' : row.type === 'test:pass' ? 'passed' :
        /cancel/i.test(data?.details?.error?.failureType) ? 'cancelled' : 'failed';
      addCase(out, data?.name, data?.details?.duration_ms, status);
      continue;
    }
    if (row?.type && row.type !== 'test:summary') {
      if (!String(row.type).startsWith('test:')) malformed = true;
      continue;
    }
    const data = row?.type === 'test:summary' ? row.data : row;
    const c = data?.counts ?? data;
    if (row?.type !== 'test:summary' && !(c && typeof c === 'object' && 'tests' in c && ('passed' in c || 'pass' in c))) {
      malformed = true;
      continue;
    }
    out.recognized = true;
    if ((data?.success !== undefined && data.success !== true) || c?.timeout || c?.timedOut || c?.errors) out.reason ||= failed;
    const counts = { total: number(c?.tests), passed: number(c?.passed ?? c?.pass), failed: number(c?.failed ?? c?.fail),
      skipped: number(c?.skipped), cancelled: number(c?.cancelled ?? c?.canceled), pending: number(c?.todo ?? c?.pending) };
    if (data.file) {
      files ??= result();
      batch(files, counts);
      out.reason ||= files.reason;
      continue;
    }
    if (files && keys.some(key => files[key] !== counts[key])) out.reason ||= mismatch;
    batch(out, counts, start);
    start = out.cases.length;
    files = null;
  }
  if (malformed || files || out.cases.length !== start) out.reason ||= incomplete;
}

const nodeKeys = { tests: 'total', pass: 'passed', fail: 'failed', skipped: 'skipped', cancelled: 'cancelled', todo: 'pending' };
const dotKeys = { failed: 'failed', '失败': 'failed', passed: 'passed', '通过': 'passed', '成功': 'passed',
  skipped: 'skipped', '跳过': 'skipped', total: 'total', '总计': 'total', '总': 'total', '合计': 'total',
  cancelled: 'cancelled', canceled: 'cancelled', '取消': 'cancelled', pending: 'pending', '待定': 'pending', '超时': 'failed', timeout: 'failed' };
const dotField = /(?:^|[,，;；\s-])(?:已)?(failed|失败|passed|通过|成功|skipped|跳过|total|总计|总|合计|cancelled|canceled|取消|pending|待定|超时|timeout)(?:数)?\s*[:：]\s*(\d+)(?=$|[\s,，;；])/gi;
const durationFactors = { ms: 1, s: 1000, m: 60000, h: 3600000, 'μs': 0.001, 'µs': 0.001 };

function dotnetDetail(line) {
  const match = /^(已通过|已跳过|未通过|已失败|失败|Passed|Skipped|Failed) (.+) \[([^\]]{1,64})\]$/i.exec(line);
  if (!match) return null;
  // VSTest 用空格连接多个单位；小于一个计时粒度时仅记录其上界，供慢例排序。
  const duration = match[3].replace(/^<\s*/, '').replaceAll(',', '.');
  const token = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|μs|µs)\s*/y;
  let ms = 0;
  while (token.lastIndex < duration.length) {
    const part = token.exec(duration);
    if (!part) return null;
    ms += Number(part[1]) * durationFactors[part[2]];
  }
  const status = /^(已通过|Passed)$/i.test(match[1]) ? 'passed' : /^(已跳过|Skipped)$/i.test(match[1]) ? 'skipped' : 'failed';
  return { name: match[2].trim(), ms, status };
}

function parseConsole(text, out, format) {
  let node = null;
  let start = 0;
  let verbose = null;
  let awaitingTotal = false;
  const finishNode = () => {
    if (!node) return;
    // 孤立的 TAP 注释（例如 Markdown 标题）不是测试终态。
    if (node.spec || Object.keys(node).length > 2) {
      out.recognized = true;
      if (node.suites && out.cases.length - start === node.total + node.suites) {
        // spec 不区分 describe 和嵌套 test；只在父级数量与套件计数吻合时排除父级。
        const items = out.cases.slice(start);
        const parents = items.filter(item => item.parent);
        if (parents.some(item => item.status !== 'passed')) out.reason ||= failed;
        if (parents.length === node.suites) {
          out.cases.length = start;
          for (const item of items) if (!item.parent) out.cases.push(item);
        }
      }
      batch(out, node, start);
    }
    start = out.cases.length;
    node = null;
  };
  const dotnetBatch = counts => {
    // normal 日志可能只保留一部分单项，不能比终态更多，也不能把失败明细算成通过。
    const actual = tally(out.cases, start);
    if (keys.some(k => actual[k] > counts[k])) out.reason ||= mismatch;
    batch(out, counts);
    start = out.cases.length;
  };
  const finishVerbose = () => {
    if (!verbose) return;
    dotnetBatch({ ...empty(), ...verbose });
    verbose = null;
  };
  let previousIndent = 0;
  let goCounts = null;
  const finishGo = () => {
    if (!goCounts || !goCounts.total) return;
    batch(out, goCounts, start);
    start = out.cases.length;
    goCounts = null;
  };
  for (const [raw] of text.matchAll(/[^\r\n]+/g)) {
    const line = raw.trim();
    if (format === 'auto') {
      // Vitest: Test Files / Errors / Tests summary lines
      if (/^Test Files\s+.+\(\d+\)$/i.test(line)) {
        if (/\b[1-9]\d*\s+(?:failed|errors?|skipped|todo|cancelled|canceled)\b/i.test(line)) out.reason ||= failed;
        continue;
      }
      if (/^Errors\s+[1-9]\d*\s+errors?\b/i.test(line)) {
        out.reason ||= failed;
        continue;
      }
      const vitestTests = /^Tests\s+(.+?)\s*\((\d+)\)$/.exec(line);
      if (vitestTests) {
        const expectedTotal = number(vitestTests[2]);
        const counts = empty();
        let matchedAny = false;
        for (const seg of vitestTests[1].split('|')) {
          const m = /^\s*(\d+)\s+(passed|failed|skipped|todo|cancelled|canceled|pending)\s*$/i.exec(seg);
          if (!m) { matchedAny = false; break; }
          matchedAny = true;
          const k = m[2].toLowerCase();
          const field = k === 'todo' ? 'pending' : k === 'canceled' ? 'cancelled' : k;
          counts[field] += number(m[1]);
        }
        if (matchedAny) {
          finishNode();
          finishVerbose();
          finishGo();
          counts.total = expectedTotal;
          batch(out, counts, start);
          start = out.cases.length;
          continue;
        }
      }
      // Jest: Test Suites summary check + Tests summary
      const jestSuites = /^Test Suites:\s+(.+),\s*(\d+)\s+total$/i.exec(line);
      if (jestSuites) {
        if (/\b[1-9]\d*\s+(?:failed|skipped|pending|todo)\b/i.test(jestSuites[1])) out.reason ||= failed;
        const passedM = /\b(\d+)\s+passed\b/i.exec(jestSuites[1]);
        if (!passedM || number(passedM[1]) !== number(jestSuites[2])) out.reason ||= failed;
        continue;
      }
      const jestTests = /^Tests:\s+(.+),\s*(\d+)\s+total$/i.exec(line);
      if (jestTests) {
        const expectedTotal = number(jestTests[2]);
        const counts = empty();
        let validJest = true;
        let matchedAny = false;
        for (const seg of jestTests[1].split(',')) {
          const m = /^\s*(\d+)\s+(passed|failed|skipped|pending|todo|obsolete)\s*$/i.exec(seg);
          if (!m) { validJest = false; break; }
          matchedAny = true;
          const k = m[2].toLowerCase();
          if (k === 'obsolete') { out.reason ||= failed; continue; }
          const field = k === 'todo' ? 'pending' : k;
          counts[field] += number(m[1]);
        }
        if (validJest && matchedAny) {
          finishNode();
          finishVerbose();
          finishGo();
          counts.total = expectedTotal;
          batch(out, counts, start);
          start = out.cases.length;
          continue;
        }
      }
      // pytest: === 42 passed in 1.23s === / === 1 failed, 41 passed, 2 skipped in 2.10s ===
      const pytestLine = /^={3,}\s+(.+?)\s+in\s+\d+(?:\.\d+)?s(?:\s+\([^)]+\))?\s+={3,}$/i.exec(line);
      if (pytestLine) {
        const counts = empty();
        let matchedCases = false;
        let validPytest = true;
        for (const seg of pytestLine[1].split(',')) {
          const m = /^\s*(\d+)\s+(passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?|rerun)\s*$/i.exec(seg);
          if (!m) { validPytest = false; break; }
          const n = number(m[1]);
          const k = m[2].toLowerCase();
          if (k === 'warnings' || k === 'warning' || k === 'rerun') continue;
          if (k === 'deselected') {
            if (n > 0) out.reason ||= failed;
            continue;
          }
          matchedCases = true;
          if (k === 'passed') counts.passed += n;
          else if (k === 'failed' || k === 'error' || k === 'errors' || k === 'xpassed') counts.failed += n;
          else if (k === 'skipped' || k === 'xfailed') counts.skipped += n;
        }
        if (validPytest && matchedCases) {
          finishNode();
          finishVerbose();
          finishGo();
          counts.total = counts.passed + counts.failed + counts.skipped;
          batch(out, counts, start);
          start = out.cases.length;
          continue;
        }
      }
      // Go test: 捕获逐例 SKIP / FAIL / panic / [no tests to run] 及包级 ok/FAIL（拒绝 (cached) 当成本次实跑通过）
      if (/^---\s+(?:SKIP|FAIL):\s+\S+/.test(line) || /^panic:\s/.test(line)) {
        out.reason ||= failed;
        continue;
      }
      if (/\[no tests to run\]/i.test(line)) {
        out.recognized = true;
        out.reason ||= '未运行测试';
        continue;
      }
      const goPkg = /^(ok|FAIL)\s*\t(\S+)\t(?:([\d.]+s)(?:\s+.*)?|(\(cached\))(?:\s+.*)?|coverage:.*)$/.exec(raw.trimEnd());
      const goBuildFail = /^FAIL\t(\S+)\s+\[(?:build|setup) failed\]/.exec(raw.trimEnd());
      if (goPkg || goBuildFail) {
        finishNode();
        finishVerbose();
        goCounts ??= empty();
        goCounts.total += 1;
        if (goPkg && goPkg[4]) {
          out.reason ||= failed;
          goCounts.skipped += 1;
        } else if (goPkg && goPkg[1] === 'ok') {
          goCounts.passed += 1;
        } else {
          goCounts.failed += 1;
        }
        continue;
      }
    }
    if (format !== 'dotnet') {
      const detail = /^(✔|✖|﹣|✗|✓) (.+) \(([\d.]+)(ms|s|m|μs|µs)\)(?: # (SKIP|TODO)\b.*)?$/.exec(line);
      if (detail) {
        finishNode();
        const [, mark, name, ms, unit, directive] = detail;
        addCase(out, name, Number(ms) * durationFactors[unit], directive === 'TODO' ? 'pending' :
          mark === '﹣' || directive === 'SKIP' ? 'skipped' : /[✖✗]/.test(mark) ? 'failed' : 'passed');
        const indent = raw.length - raw.trimStart().length;
        if (indent < previousIndent) out.cases.at(-1).parent = true;
        previousIndent = indent;
        continue;
      }
      const stat = /^(ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)$/.exec(line);
      if (stat) {
        const [, prefix, key, value] = stat;
        if (key === 'tests') {
          finishNode();
          node = { spec: prefix === 'ℹ' };
          if (node.spec) out.recognized = true;
        }
        if (node) {
          const field = nodeKeys[key] || key;
          if (Object.hasOwn(node, field)) out.reason ||= mismatch;
          node[field] = number(value);
        }
        continue;
      }
      const total = /^\[TianGong test\] 合计 (\d+) 条，通过 (\d+)，失败 (\d+)，取消 (\d+)，跳过 (\d+)，待办 (\d+)/.exec(line);
      if (total) {
        finishNode();
        const [, tests, passed, fail, cancelled, skipped, pending] = total.map(Number);
        const counts = { total: tests, passed, failed: fail, cancelled, skipped, pending };
        if (!out.recognized) batch(out, counts);
        else if (keys.some(k => out[k] !== counts[k])) out.reason ||= mismatch;
        continue;
      }
    }
    if (format === 'node-spec') continue;
    const row = dotnetDetail(line);
    if (row) {
      finishNode();
      finishVerbose();
      addCase(out, row.name, row.ms, row.status);
      continue;
    }
    if (/^(?:Test Run Successful\.?|测试运行成功[。.]?)$/i.test(line)) {
      if (awaitingTotal) out.reason ||= incomplete;
      out.recognized = true;
      awaitingTotal = true;
      continue;
    }
    if (/^(?:[1-9]\d*\s+(?:skipped|pending)|(?:skipped|(?:已)?跳过数?)\s*[:：=]?\s*[1-9]\d*)$/i.test(line)) out.reason ||= failed;
    if (/^(?:Test Run (?:Failed|Aborted|Canceled|Cancelled|Timed Out)|测试运行(?:失败|已中止|已取消|超时)|No test is available\b|No test matches\b|没有可用的测试|未找到匹配.*测试)/i.test(line)) {
      out.recognized = true;
      out.reason ||= '测试未运行或运行失败';
      continue;
    }
    const heading = /^(?:Total tests|测试总数)\s*[:：]\s*(\d+)$/i.exec(line);
    if (heading) {
      finishVerbose();
      out.recognized = true;
      awaitingTotal = false;
      verbose = { total: number(heading[1]) };
      continue;
    }
    const fields = [];
    for (const field of line.matchAll(dotField)) {
      if (fields.length >= 12) throw Error(mismatch);
      fields.push(field);
    }
    if (verbose && fields.length === 1) {
      const key = dotKeys[fields[0][1].toLowerCase()];
      if (Object.hasOwn(verbose, key)) out.reason ||= mismatch;
      verbose[key] = number(fields[0][2]);
      continue;
    }
    const prefix = /^(?:Passed|Failed|已通过|通过|失败|未通过)\s*[!！]\s*-|^(?:Test summary|测试摘要)\s*[:：]/i.test(line);
    if (!prefix && (fields.length < 4 || !fields.some(m => dotKeys[m[1].toLowerCase()] === 'total') ||
        !fields.some(m => dotKeys[m[1].toLowerCase()] === 'skipped'))) continue;
    finishNode();
    finishVerbose();
    out.recognized = true;
    awaitingTotal = false;
    if (/^(?:Failed|失败|未通过)/i.test(line)) out.reason ||= failed;
    const counts = {};
    for (const [, label, value] of fields) {
      const key = dotKeys[label.toLowerCase()];
      if (Object.hasOwn(counts, key)) out.reason ||= mismatch;
      counts[key] = number(value);
    }
    dotnetBatch({ cancelled: 0, pending: 0, ...counts });
  }
  finishNode();
  finishVerbose();
  finishGo();
  if (awaitingTotal || out.cases.length !== start) out.reason ||= incomplete;
}

// 只接受测试报告需要的 XML 子集。逐个消费标记，拒绝 DTD、实体声明、重复属性、
// 非法嵌套和第二个根；注释、CDATA、日志里的示例不能伪造测试结果。
function decode(value) {
  const entities = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  return value.replace(/&(?:(lt|gt|amp|quot|apos)|#(x[\da-fA-F]+|\d+));|&/g, (_, key, code) => {
    if (key) return entities[key];
    if (!code) throw Error('非法 XML 实体');
    return String.fromCodePoint(Number(code.startsWith('x') ? '0' + code : code));
  });
}

function* elements(text) {
  const tag = /<(\/?)([\w:.-]+)/y;
  const attr = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const end = /\s*(\/?)>/y;
  const stack = [];
  let root = false;
  let pos = 0;
  while (pos < text.length) {
    if (text[pos] !== '<') {
      const next = text.indexOf('<', pos);
      const body = text.slice(pos, next < 0 ? text.length : next);
      if (!stack.length && body.trim()) throw Error(incomplete);
      if (body.includes('&')) decode(body);
      pos += body.length;
      continue;
    }
    const stop = text.startsWith('<!--', pos) ? '-->' : stack.length && text.startsWith('<![CDATA[', pos) ? ']]>' :
      !pos && /^<\?xml\s/.test(text) ? '?>' : null;
    if (stop) {
      const next = text.indexOf(stop, pos + 2);
      if (next < 0) throw Error(incomplete);
      pos = next + stop.length;
      continue;
    }
    tag.lastIndex = pos;
    const match = tag.exec(text);
    if (!match || stack.length > 64) throw Error('非法 XML 标记或嵌套过深');
    pos = tag.lastIndex;
    const [, close, full] = match;
    const name = full.split(':').at(-1);
    const attributes = Object.create(null);
    let size = 0;
    while (!close) {
      attr.lastIndex = pos;
      const part = attr.exec(text);
      if (!part) break;
      if (++size > 128 || part[1] in attributes) throw Error('XML 属性重复或过多');
      attributes[part[1]] = decode(part[2] ?? part[3]);
      pos = attr.lastIndex;
    }
    end.lastIndex = pos;
    const tail = end.exec(text);
    if (!tail) throw Error(incomplete);
    pos = end.lastIndex;
    if (close) {
      if (tail[1] || stack.pop() !== full) throw Error(incomplete);
    } else {
      if (!stack.length && root) throw Error(incomplete);
      root = true;
      yield { name, attributes };
      if (!tail[1]) {
        stack.push(full);
        continue;
      }
    }
    yield { name, close: true };
  }
  if (stack.length || !root) throw Error(incomplete);
}

function trxMs(value) {
  const m = /^(?:(\d+)\.)?(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value);
  return m ? (((Number(m[1] || 0) * 24 + Number(m[2])) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : null;
}

function parseXml(text, out, format) {
  const stack = [];
  let trx;
  let summary;
  let counters;
  for (const { name, close, attributes: a } of elements(text)) {
    const parent = stack.at(-1);
    if (close) {
      const frame = stack.pop();
      if (name === 'testsuites' || name === 'testsuite') {
        const c = tally(out.cases, frame.start);
        const attrs = frame.a;
        if (attrs.tests !== undefined && number(attrs.tests) !== c.total) out.reason ||= mismatch;
        for (const key of ['failures', 'errors', 'skipped', 'disabled', 'cancelled', 'pending', 'timeouts']) {
          if (attrs[key] !== undefined && number(attrs[key]) > 0) out.reason ||= failed;
        }
        if (!c.total && name === 'testsuite') out.reason ||= '未运行测试';
      }
      continue;
    }
    if (!parent) {
      trx = name === 'TestRun';
      if ((!trx && name !== 'testsuite' && name !== 'testsuites') || (format === 'trx' && !trx) || (format === 'junit' && trx)) throw Error('测试报告格式不符');
      out.recognized = true;
    }
    stack.push({ name, a, start: out.cases.length });
    if (trx) {
      if (name === 'ResultSummary') {
        if (summary || parent?.name !== 'TestRun') throw Error(incomplete);
        summary = a;
        if (!/^(Completed|Passed)$/.test(a.outcome)) out.reason ||= failed;
      } else if (name === 'Counters') {
        if (counters || parent?.name !== 'ResultSummary') throw Error(incomplete);
        counters = a;
      } else if (name === 'UnitTestResult') {
        if (parent?.name !== 'Results' && parent?.name !== 'InnerResults') throw Error(incomplete);
        const status = a.outcome === 'Passed' ? 'passed' : /^(NotExecuted|Skipped|NotRunnable)$/.test(a.outcome) ? 'skipped' :
          /^(Aborted|Cancel(?:l)?ed)$/.test(a.outcome) ? 'cancelled' : /^(Pending|InProgress)$/.test(a.outcome) ? 'pending' : 'failed';
        addCase(out, a.testName, trxMs(a.duration), status);
      } else if (name === 'RunInfo' && /^(Error|Failed|Timeout|Aborted)$/.test(a.outcome)) out.reason ||= failed;
    } else if (name === 'testcase') {
      if (!['testsuite', 'testsuites'].includes(parent?.name)) throw Error(incomplete);
      let status = 'passed';
      for (const state of [a.status, a.result]) {
        if (state === undefined || /^(run|pass|passed|success|completed)$/i.test(state)) continue;
        status = /^(skipped|disabled|notrun|ignored|suppressed)$/i.test(state) ? 'skipped' :
          /^cancel(?:l)?ed$/i.test(state) ? 'cancelled' : /^(todo|pending)$/i.test(state) ? 'pending' : 'failed';
        if (status === 'failed') break;
      }
      addCase(out, a.name, Number(a.time) * 1000, status);
    } else if (['failure', 'error', 'skipped', 'cancelled', 'timeout', 'pending'].includes(name)) {
      if (parent?.name !== 'testcase') throw Error(incomplete);
      const item = out.cases.at(-1);
      if (item.status !== 'failed') item.status = name === 'skipped' && a.type === 'todo' ? 'pending' : keys.includes(name) ? name : 'failed';
    }
  }
  const c = tally(out.cases);
  if (trx) {
    if (!summary || !counters) throw Error(incomplete);
    if (number(counters.total) !== c.total || number(counters.passed) !== c.passed || number(counters.failed) !== c.failed ||
        (counters.executed !== undefined && number(counters.executed) !== c.total - c.skipped)) out.reason ||= mismatch;
    for (const [key, value] of Object.entries(counters)) {
      if (!['total', 'executed', 'passed'].includes(key) && number(value)) out.reason ||= failed;
    }
  }
  batch(out, c);
}

/** 识别的是完整测试终态，不把单项日志、任意 JSON 或普通命令当作测试结论。 */
export function parseTestReport(text, format = 'auto') {
  const out = result();
  if (typeof text !== 'string' || !text) return { ...out, reason: incomplete };
  if (text.length > MAX_TEST_REPORT_BYTES || Buffer.byteLength(text) > MAX_TEST_REPORT_BYTES) return { ...out, reason: '测试报告过大' };
  try {
    text = text.trim().replace(/^Command exited with code -?\d+\.?\s*(?:Command output:\s*)?/i, '');
    if (format === 'spec') format = 'node-spec';
    const auto = format === 'auto';
    const xml = text.startsWith('<') && /<(?:[\w.-]+:)?(?:TestRun|testsuites?)\b/.test(text);
    const json = /^[\[{]/.test(text) && /"(?:test:summary|test:pass|test:fail|counts|tests)"/.test(text);
    if (['xml', 'trx', 'junit'].includes(format) || (auto && xml)) {
      out.recognized = /<!DOCTYPE\s+(?:[\w.-]+:)?(?:testsuites?|TestRun)\b/.test(text);
      parseXml(text, out, format);
    } else if (['node-json', 'ndjson', 'json', 'jsonl'].includes(format) || (auto && json)) {
      out.recognized = /"type"\s*:\s*"test:summary"/.test(text);
      parseNode(text, out);
    } else if (auto || format === 'dotnet' || format === 'node-spec') {
      parseConsole(stripVTControlCharacters(text), out, format);
    }
  } catch (error) {
    out.reason ||= error.constructor === Error ? error.message : '测试报告格式无效';
  }
  for (const item of out.cases) delete item.parent;
  if (!out.recognized) out.reason ||= '未识别测试终态';
  out.ok = out.recognized && !out.reason && out.total > 0;
  return out;
}
