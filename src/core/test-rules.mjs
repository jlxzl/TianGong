/**
 * 天工（TianGong）测试文件识别与构造特征单一事实源（纯正则，零外部与文件 I/O 依赖）
 * - 供 verification-plan.mjs（分级选测）与 repo-hygiene-audit.mjs（静态构造门禁）共同复用，避免规则漂移
 */

const CS = /\.cs$/i;

export function isTestFile(file, text) {
  if (CS.test(file)) return /(?:Tests?|Specs?|Benchmarks?)\.cs$/i.test(file) ||
    /\[\s*(?:\w+\.)*(?:Fact|Theory|Test|TestCase|TestMethod|DataTestMethod|TestCaseSource|Benchmark)(?:Attribute)?\b/.test(text);
  return /(?:[._-](?:test|spec|bench|e2e)|^(?:test|spec))\.[cm]?[jt]sx?$/i.test(file) ||
    /(?:^|\/)__tests__\//.test(file) || (/(?:^|\/)tests?\//i.test(file) && /(?:^|\n)\s*(?:test|it|describe)\s*\(/.test(text));
}

// 各专项独立触发，避免一次性能变更把无关的灾备和迁移都塞进首轮。
export const TEST_SPECIAL_RULES = Object.freeze({
  'large-data': /大数据|海量|百万|大批量|(?:full|baseline|dataset|import|export)[_ -]?[1-9](?:_?\d){4,}(?!\d)|large[._ -]?(?:data|volume|batch)|big[._ -]?data|million|\b(?:count|size|limit|rows|rowCount|records|recordCount|items|itemCount|batchSize|entityCount)\s*[:=]\s*[1-9](?:_?\d){4,}\b|\bRange\s*\(\s*\d+\s*,\s*[1-9](?:_?\d){4,}\b|(?:\bEnumerable\.Repeat|(?<!\.)\bRepeat)\s*\((?:[^()\n]|\([^()\n]*\)){1,120},\s*[1-9](?:_?\d){4,}\b|(?<!\.)\bArray(?:\.from)?\s*\(\s*(?:\{\s*length\s*:\s*)?[1-9](?:_?\d){4,}\b|\b(?:for\s*\([^;\n]*;|while\s*\()\s*\w+\s*<=?\s*[1-9](?:_?\d){4,}\b|\b(?:i|j|k|idx|index|row)\s*<=?\s*[1-9](?:_?\d){4,}\b/i,
  performance: /性能|压测|吞吐|benchmark|load[._ -]?test|stress(?:test|\b)|throughput|performance(?:test|spec|\b(?!\.now))|(?:^|[./_-])perf(?:test|[./_-])|\bStopwatch\.(?:StartNew|GetTimestamp)/i,
  disaster: /灾备|容灾|故障转移|备份恢复|disaster|fail[._ -]?over|backup|restore(?:database|from|test)|chaos(?:test|\b)/i,
  migration: /迁移|migrat(?:e|ion)|schema[._ -]?upgrade|\bALTER\s+TABLE\b/i
});

export const TEST_CONSTRUCTION_RULES = Object.freeze({
  ...TEST_SPECIAL_RULES,
  serial: /串行|(?:^|[^a-z])serial(?:tests?|collection|\b)|(?:NonParallelizable|DoNotParallelize|DisableParallelization|DisableTestParallelization)|concurrency\s*:\s*(?:false|1\b)/i,
  database: /数据库|(?:sql(?:ite|server|sugar|connection|client)|DbContext|DbConnection|DatabaseSync|UseInMemoryDatabase|EntityFramework|postgres|mysql|mongodb|redis|database|(?:^|[./_"'-])db(?:tests?|[./_"'-]))/i,
  integration: /集成|契约|integration|contract|WebApplicationFactory|TestServer|HttpClient/i,
  'cross-module': /跨模块|端到端|e2e|end[._ -]?to[._ -]?end|playwright|testcontainers|child_process|Process\.Start|docker|cross[._ -]?module/i,
  slow: /慢测|\b(?:sleep|delay|setTimeout|setInterval|waitFor\w*|SpinUntil|pollUntil)\s*\(|TimeSpan\.From(?:Seconds|Minutes)|(?:^|[./_-])slow(?:test|[./_-])/i
});

export const TEST_CASE_SPLIT_RE = /\[\s*(?:\w+\.)*(?:Fact|Theory|Test|TestCase|TestMethod|DataTestMethod|Benchmark)\b|\b(?:test|it)(?:\.\w+)?\s*\(/g;
