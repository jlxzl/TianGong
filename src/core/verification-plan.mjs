// 只读选测建议，不加载项目配置、执行构建或把建议当成验收证据。
import { closeSync, constants, fstatSync, opendirSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { requirePlainPath } from './secret-scan.mjs';

const LEVELS = [
  ['语法、静态检查与局部编译', 5000], ['影响单测', 30000], ['模块集成与契约', 120000],
  ['跨模块与串行', 300000], ['完整回归', 600000], ['大数据、性能、灾备与迁移专项', null]
];
const MAX_FILE = 1024 * 1024;
const MAX_TOTAL = 64 * MAX_FILE;
const JS = /\.[cm]?[jt]sx?$/i;
const CS = /\.cs$/i;
const PROJECT = /\.csproj$/i;
const SHARED = /(?:^|\/)(?:package(?:-lock)?\.json|(?:pnpm-lock|pnpm-workspace)\.yaml|yarn\.lock|global\.json|nuget\.config|directory\.[^/]+\.(?:props|targets)|[^/]+\.(?:slnx?|csproj|props|targets|runsettings)|(?:tsconfig|jsconfig|appsettings)(?:\.[^/]*)?\.json|[^/]+\.config\.[^/]+|scripts\/(?:test[^/]*|build)\.mjs|test\/helpers\/isolate-tiangong-home\.mjs)$/i;
const SKIP_DIR = /^(?:node_modules|bin|obj|dist|out|coverage|vendor|TestResults|artifacts|secrets?|credentials?|keys?|certificates?)$/i;
const PRIVATE = /^(?:env|secrets?|credentials?|passwords?|tokens?|private[-_]?keys?|api[-_]?keys?|id_rsa|id_ed25519|appsettings|connectionstrings?)(?:\.|$)/i;
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

function relativeName(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[:\x00-\x1f]/.test(value)) return null;
  const file = value.replaceAll('\\', '/').replace(/^\.\//, '');
  return file.split('/').every(part => part && !/[. ]$/.test(part)) ? file : null;
}

// 用目录流限制超宽目录；只对枚举到的普通源码文件开句柄，依赖路径只在内存中查表。
function inventory(root, fail) {
  const files = new Set();
  let entries = 0;
  function visit(dir, depth) {
    if (depth > 24) return fail('目录深度超限');
    const path = join(root, dir);
    requirePlainPath(path, { directory: true });
    const stream = opendirSync(path);
    try {
      for (let entry; (entry = stream.readSync());) {
        if (++entries > 30000) throw new RangeError();
        const name = entry.name;
        if (name.startsWith('.') || PRIVATE.test(name) || (entry.isDirectory() &&
          (SKIP_DIR.test(name) || (!dir && /^(?:references|release)$/i.test(name))))) continue;
        const file = dir ? `${dir}/${name}` : name;
        if (relativeName(file) !== file || entry.isSymbolicLink()) fail('已跳过链接或异常路径');
        else if (entry.isDirectory()) visit(file, depth + 1);
        else if (entry.isFile()) files.add(file);
        else fail('已跳过特殊文件');
      }
    } finally { stream.closeSync(); }
  }
  try {
    if (typeof root !== 'string' || !isAbsolute(root) || /^[/\\]{2}/.test(root)) throw new Error();
    visit('', 0);
  } catch (error) { fail(error instanceof RangeError ? '目录条目超限' : '工作区或目录不可安全访问'); }
  return files;
}

function source(path, remaining) {
  const before = requirePlainPath(path);
  if (before.size > MAX_FILE || before.size > remaining) throw new RangeError();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== stat.size || fstatSync(fd).size !== stat.size) throw new Error();
    return bytes;
  } finally { closeSync(fd); }
}

function isTest(file, text) {
  if (CS.test(file)) return /(?:Tests?|Specs?|Benchmarks?)\.cs$/i.test(file) ||
    /\[\s*(?:\w+\.)*(?:Fact|Theory|Test|TestCase|TestMethod|DataTestMethod|TestCaseSource|Benchmark)(?:Attribute)?\b/.test(text);
  return /(?:[._-](?:test|spec|bench|e2e)|^(?:test|spec))\.[cm]?[jt]sx?$/i.test(file) ||
    /(?:^|\/)__tests__\//.test(file) || (/(?:^|\/)tests?\//i.test(file) && /(?:^|\n)\s*(?:test|it|describe)\s*\(/.test(text));
}

// 各专项独立触发，避免一次性能变更把无关的灾备和迁移都塞进首轮。
const SPECIAL = {
  'large-data': /大数据|海量|百万|大批量|(?:full|baseline|dataset|import|export)[_ -]?[1-9](?:_?\d){4,}(?!\d)|large[._ -]?(?:data|volume|batch)|big[._ -]?data|million|(?:\b(?:count|size|length|rows|limit|batchSize)\s*[:=]|\bRange\(\s*\d+\s*,|\b(?:Array|Repeat)\(|\b\w+\s*<=?)\s*[1-9](?:_?\d){4,}\b/i,
  performance: /性能|压测|吞吐|benchmark|load[._ -]?test|stress(?:test|\b)|throughput|performance(?:test|spec|\b(?!\.now))|(?:^|[./_-])perf(?:test|[./_-])|\bStopwatch\.(?:StartNew|GetTimestamp)/i,
  disaster: /灾备|容灾|故障转移|备份恢复|disaster|fail[._ -]?over|backup|restore(?:database|from|test)|chaos(?:test|\b)/i,
  migration: /迁移|migrat(?:e|ion)|schema[._ -]?upgrade|\bALTER\s+TABLE\b/i
};
const RULES = {
  ...SPECIAL,
  serial: /串行|(?:^|[^a-z])serial(?:tests?|collection|\b)|(?:NonParallelizable|DoNotParallelize|DisableParallelization|DisableTestParallelization)|concurrency\s*:\s*(?:false|1\b)/i,
  database: /数据库|(?:sql(?:ite|server|sugar|connection|client)|DbContext|DbConnection|DatabaseSync|UseInMemoryDatabase|EntityFramework|postgres|mysql|mongodb|redis|database|(?:^|[./_"'-])db(?:tests?|[./_"'-]))/i,
  integration: /集成|契约|integration|contract|WebApplicationFactory|TestServer|HttpClient/i,
  'cross-module': /跨模块|端到端|e2e|end[._ -]?to[._ -]?end|playwright|testcontainers|child_process|Process\.Start|docker|cross[._ -]?module/i,
  slow: /慢测|\b(?:sleep|delay|setTimeout|setInterval|waitFor\w*|SpinUntil|pollUntil)\s*\(|TimeSpan\.From(?:Seconds|Minutes)|(?:^|[./_-])slow(?:test|[./_-])/i
};
const CASE = /\[\s*(?:\w+\.)*(?:Fact|Theory|Test|TestCase|TestMethod|DataTestMethod|Benchmark)\b|\b(?:test|it)(?:\.\w+)?\s*\(/g;

function classify(file, text, durationMs) {
  const risks = new Set();
  for (const [risk, pattern] of Object.entries(RULES)) if (pattern.test(file) || pattern.test(text)) risks.add(risk);
  // 同一文件有轻重两种用例时，文件级调度按较重者处理，不能以其中的快例代表整份文件。
  if (risks.size) {
    let heavy = false, light = false;
    for (const part of text.split(CASE).slice(1)) {
      if (Object.values(RULES).some(pattern => pattern.test(part))) heavy = true;
      else light = true;
      if (heavy && light) { risks.add('mixed'); break; }
    }
  }
  if (durationMs >= 10000) risks.add('slow');
  if (durationMs > LEVELS[2][1]) risks.add('long-running');
  return { file, risks: [...risks], durationMs };
}

function tier(risks) {
  if (risks.some(risk => Object.hasOwn(SPECIAL, risk))) return 5;
  if (risks.some(risk => ['cross-module', 'serial', 'mixed', 'long-running'].includes(risk))) return 3;
  return risks.length ? 2 : 1;
}

function localTarget(file, spec, files) {
  const name = spec.replaceAll('\\', '/');
  if (name.startsWith('/') || name.includes(':')) return null;
  const base = posix.join(posix.dirname(file), name);
  if (files.has(base)) return base;
  const emitted = base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
  if (files.has(emitted)) return emitted;
  for (const ext of EXTENSIONS) {
    if (files.has(base + ext)) return base + ext;
    if (files.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  }
  return null;
}

function nodeLinks(file, text, files, link, uncertain) {
  function dependency(spec) {
    if (!spec.startsWith('.')) {
      if (/^(?:@\/|~\/|#|\/|file:)/.test(spec)) uncertain.add(file);
      return;
    }
    const target = localTarget(file, spec.split(/[?#]/, 1)[0], files);
    if (target) link(target, file);
    else if (!PRIVATE.test(posix.basename(spec))) uncertain.add(file);
  }
  for (const m of text.matchAll(/\b(?:from|import)\s*['"]([^'"\r\n]{1,2048})['"]/g)) dependency(m[1]);
  for (const m of text.matchAll(/\b(?:import|require(?:\.resolve)?)\s*\((?!\s*\?)\s*(?:(['"`])([^'"`\r\n]{1,2048})\1\s*[,)])?/g)) {
    if (m[2] && !m[2].includes('${')) dependency(m[2]);
    else uncertain.add(file);
  }
  // 子进程入口与静态资源常用 URL 或仓库相对路径读取，只有清单中已存在的文件才补边。
  for (const m of text.matchAll(/\bnew\s+URL\(\s*['"](\.[^'"\r\n]{1,2048})['"]\s*,\s*import\.meta\.url/g)) {
    const target = localTarget(file, m[1], files);
    if (target) link(target, file);
  }
  if (/\bimport\.meta\.glob\b|\brequire\.context\b/.test(text)) uncertain.add(file);
}

function owner(file, projects) {
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    if (projects.has(dir)) return projects.get(dir);
    if (dir === '.') return [];
  }
}

function dotnetLinks(file, text, test, graph) {
  const { files, link, uncertain, projects, serialProjects } = graph;
  if (PROJECT.test(file)) {
    for (const m of text.matchAll(/<ProjectReference\b([^>]*)>/gi)) {
      const spec = /\bInclude\s*=\s*["']([^"']+)["']/i.exec(m[1])?.[1];
      const target = spec && localTarget(file, spec, files);
      if (target) link(target, file);
      else uncertain.add(file);
    }
    return;
  }
  // 以最近的项目目录确定归属；同目录多项目取并集。命名空间和同名测试补充无工程文件的子树。
  for (const project of owner(file, projects)) {
    if (test) link(project, file);
    else link(file, project);
    if (/\[assembly:\s*(?:CollectionBehavior\([^)]*DisableTestParallelization\s*=\s*true|DoNotParallelize)/i.test(text)) serialProjects.add(project);
  }
  const stem = posix.basename(file, '.cs').replace(/(?:Tests?|Specs?|Benchmarks?)$/i, '').toLowerCase();
  if (test) link(`type:${stem}`, file);
  else link(file, `type:${stem}`);
  for (const m of text.matchAll(/\bnamespace\s+([\w.]+)/g)) {
    if (!test) link(file, `ns:${m[1]}`);
    else link(`ns:${m[1].replace(/\.(?:Tests?|Specs?)$/, '')}`, file);
  }
  for (const m of text.matchAll(/\busing\s+(?:static\s+)?(?:\w+\s*=\s*)?(?:global::)?([\w.]+)\s*;/g)) link(`ns:${m[1]}`, file);
  if (/\bAssembly\.Load\w*\s*\(|\bType\.GetType\s*\(/.test(text)) uncertain.add(file);
}

function buildGraph(root, files, durations, fail) {
  const reverse = new Map(), projects = new Map(), serialProjects = new Set(), uncertain = new Set();
  const tests = new Map();
  let remaining = MAX_TOTAL, edges = 0;
  function link(from, to) {
    if (++edges > 150000) throw new RangeError();
    if (!reverse.has(from)) reverse.set(from, new Set());
    reverse.get(from).add(to);
  }
  for (const file of files) if (PROJECT.test(file)) {
    const dir = posix.dirname(file);
    if (!projects.has(dir)) projects.set(dir, []);
    projects.get(dir).push(file);
  }
  const graph = { files, projects, serialProjects, link, uncertain };
  for (const file of [...files].sort()) {
    if (!(JS.test(file) || CS.test(file) || PROJECT.test(file))) continue;
    try {
      const bytes = source(join(root, file), remaining);
      remaining -= bytes.length;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) throw new Error();
      const test = !PROJECT.test(file) && isTest(file, text);
      if (test) tests.set(file, classify(file, text, durations.get(file) ?? null));
      if (JS.test(file)) nodeLinks(file, text, files, link, uncertain);
      else dotnetLinks(file, text, test, graph);
    } catch (error) {
      fail(error instanceof RangeError ? '源码大小或依赖数量超限' : '源码不可安全读取或解析');
      if (edges > 150000) break;
    }
  }
  for (const item of tests.values()) {
    if (CS.test(item.file) && !item.risks.includes('serial') && owner(item.file, projects).some(p => serialProjects.has(p))) item.risks.push('serial');
    item.level = `L${tier(item.risks)}`;
  }
  return { reverse, tests, uncertain };
}

function closure(starts, edges) {
  const seen = new Set(starts);
  for (const file of seen) for (const next of edges.get(file) || []) seen.add(next);
  return seen;
}

/** paths 和 history.file 均为仓库相对路径；返回值只含测试路径、风险标签和调度建议。 */
export function planVerification({ workspaceRoot, paths, history = [] } = {}) {
  const reasons = new Set();
  let fallback = false, incomplete = false;
  function widen(reason) { fallback = true; reasons.add(reason); }
  function fail(reason) { incomplete = true; widen(reason); }
  const durations = new Map();
  if (Array.isArray(history)) for (const row of history.slice(-50000)) {
    const file = relativeName(row?.file), ms = row?.durationMs;
    if (file && Number.isFinite(ms) && ms >= 0) durations.set(file, Math.max(ms, durations.get(file) || 0));
  }
  const files = inventory(workspaceRoot, fail);
  const { reverse, tests, uncertain } = buildGraph(workspaceRoot, files, durations, fail);
  if (!tests.size) fail('未发现可识别的测试，需由项目原生入口确认');
  const changes = new Set();
  if (!Array.isArray(paths) || !paths.length) widen('无有效改动范围');
  else if (paths.length > 5000) widen('改动路径数量超限');
  else for (const raw of paths) {
    const file = relativeName(raw);
    if (!file || !files.has(file)) widen('删除、未知或不安全路径');
    else if (SHARED.test(file)) widen('共享配置或构建入口变更');
    else changes.add(file);
  }
  // 一次反查哪些源文件能到达测试；即使同批已有命中，也不能静默吞掉另一个未映射的改动。
  const forward = new Map();
  for (const [dep, users] of reverse) for (const user of users) {
    if (!forward.has(user)) forward.set(user, []);
    forward.get(user).push(dep);
  }
  const mapped = closure(tests.keys(), forward);
  if ([...changes].some(file => !mapped.has(file))) widen('存在缺少测试映射的改动');
  const affected = closure(changes, reverse);
  const jsChanged = [...changes].some(file => JS.test(file));
  const csChanged = [...changes].some(file => CS.test(file));
  if (jsChanged || csChanged) {
    const dynamic = [...uncertain].filter(file => JS.test(file) ? jsChanged : csChanged);
    if (dynamic.some(file => !mapped.has(file))) widen('动态或未解析依赖缺少测试映射');
    if (dynamic.length) {
      reasons.add('已扩围到动态或未解析依赖的使用方，静态分析不能证明覆盖');
      for (const file of closure(dynamic, reverse)) affected.add(file);
    }
  }
  const all = [...tests.keys()];
  const specialties = [];
  for (const [risk, pattern] of Object.entries(SPECIAL)) {
    const triggered = fallback || [...changes].some(file => pattern.test(file));
    const selected = all.filter(file => tests.get(file).risks.includes(risk) && (triggered || affected.has(file)));
    if (selected.length) {
      specialties.push({ risk, files: selected });
      for (const file of selected) affected.add(file);
    }
  }
  const impacted = fallback ? all : all.filter(file => affected.has(file));
  const levels = LEVELS.map(([title, budgetMs], n) => ({
    level: `L${n}`, title, budgetMs, files: n === 4 ? all : impacted.filter(file => tests.get(file).level === `L${n}`)
  }));
  // 预算是首轮候选的估计值，不是超时豁免。未知耗时按 1 秒占位，原始记录保持 null。
  const firstRound = [];
  const estimate = file => tests.get(file).durationMs ?? 1000;
  let remaining = levels[1].budgetMs - levels[0].budgetMs;
  for (const file of [...levels[1].files].sort((a, b) => Number(changes.has(b)) - Number(changes.has(a)) || estimate(a) - estimate(b))) {
    if (estimate(file) > remaining) continue;
    firstRound.push(file);
    remaining -= estimate(file);
  }
  const first = new Set(firstRound);
  return {
    levels, impacted, fallback, incomplete, reasons: [...reasons], firstRound,
    requiredLater: impacted.filter(file => !first.has(file)), specialties, tests: [...tests.values()]
  };
}
