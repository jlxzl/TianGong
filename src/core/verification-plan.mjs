// 只读选测建议，不加载项目配置、执行构建或把建议当成验收证据。
import { closeSync, constants, fstatSync, opendirSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { requirePlainPath } from './plain-path.mjs';
import {
  TEST_CASE_SPLIT_RE,
  TEST_CONSTRUCTION_RULES,
  TEST_SPECIAL_RULES,
  isTestFile
} from './test-rules.mjs';
import { loadTestTiers, matchTestTiersForPaths } from './test-tiers.mjs';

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

export {
  isTestFile,
  TEST_SPECIAL_RULES,
  TEST_CONSTRUCTION_RULES,
  TEST_CASE_SPLIT_RE
};

const SPECIAL = TEST_SPECIAL_RULES;
const RULES = TEST_CONSTRUCTION_RULES;
const CASE = TEST_CASE_SPLIT_RE;
const isTest = isTestFile;

// 引号、模板字符串、正则与 C# 原生/逐字字符串感知的轻量词法注释剥离器，绝不吞掉字面量内的 // 或 /*。
function stripSourceComments(text, isCs = false) {
  const src = String(text || '');
  const out = [];
  const len = src.length;
  let i = 0;
  let prevSignificant = '';
  const regexAllowedAfter = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>', '\n']);

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    // 行注释 //
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i += 1;
      out.push(' ');
      continue;
    }

    // 块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out.push('\n');
        i += 1;
      }
      if (i < len) i += 2;
      out.push(' ');
      continue;
    }

    // C# 逐字字符串 @"..." / $@"..." 与原始三引号 """..."""
    if (isCs && ch === '"' && next === '"' && src[i + 2] === '"') {
      let quotes = 0;
      while (i < len && src[i] === '"') { out.push(src[i]); quotes += 1; i += 1; }
      const delim = '"'.repeat(quotes);
      const end = src.indexOf(delim, i);
      if (end < 0) { out.push(src.slice(i)); break; }
      out.push(src.slice(i, end + quotes));
      i = end + quotes;
      prevSignificant = '"';
      continue;
    }
    if (isCs && ((ch === '@' && next === '"') || (ch === '$' && next === '@' && src[i + 2] === '"') || (ch === '@' && next === '$' && src[i + 2] === '"'))) {
      const startQuote = ch === '@' && next === '"' ? i + 1 : i + 2;
      out.push(src.slice(i, startQuote + 1));
      i = startQuote + 1;
      while (i < len) {
        out.push(src[i]);
        if (src[i] === '"') {
          if (src[i + 1] === '"') { out.push('"'); i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      prevSignificant = '"';
      continue;
    }

    // 普通字符串 '...' / "..."
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = src[i];
        out.push(c);
        i += 1;
        if (c === '\\' && i < len) { out.push(src[i]); i += 1; continue; }
        if (c === quote) break;
      }
      prevSignificant = quote;
      continue;
    }

    // JS 模板字符串 `...`（不进入复杂嵌套，仅保留完整字面量免误删内部 // 或 /*）
    if (!isCs && ch === '`') {
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = src[i];
        out.push(c);
        i += 1;
        if (c === '\\' && i < len) { out.push(src[i]); i += 1; continue; }
        if (c === '`') break;
      }
      prevSignificant = '`';
      continue;
    }

    // JS 正则字面量 /.../flags
    if (!isCs && ch === '/' && next !== '/' && next !== '*' && regexAllowedAfter.has(prevSignificant)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const c = src[j];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; j += 1; break; }
        j += 1;
      }
      if (closed) {
        while (j < len && /[a-z]/i.test(src[j])) j += 1;
        out.push(src.slice(i, j));
        i = j;
        prevSignificant = '/';
        continue;
      }
    }

    out.push(ch);
    if (!/[ \t\r]/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        // 识别 return / case / throw 等后可接正则字面量的关键字
        const wordStart = i;
        while (i + 1 < len && /[A-Za-z0-9_$]/.test(src[i + 1])) {
          i += 1;
          out.push(src[i]);
        }
        const word = src.slice(wordStart, i + 1);
        prevSignificant = /^(?:return|case|throw|in|of|typeof|instanceof|void|delete|new|yield|await)$/.test(word) ? '=' : 'id';
      } else {
        prevSignificant = ch;
      }
    }
    i += 1;
  }
  return out.join('');
}

function classify(file, text, durationMs) {
  const risks = new Set();
  const codeText = stripSourceComments(text, CS.test(file));
  for (const [risk, pattern] of Object.entries(RULES)) {
    if (pattern.test(file) || pattern.test(codeText)) risks.add(risk);
  }
  // 同一文件有轻重两种用例时，文件级调度按较重者处理，不能以其中的快例代表整份文件。
  if (risks.size) {
    let heavy = false, light = false;
    for (const part of codeText.split(CASE).slice(1)) {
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
  const loadedContract = loadTestTiers(workspaceRoot);
  let tiersContract = null;
  let tiersContractError = null;
  if (loadedContract.exists && loadedContract.valid && loadedContract.config) {
    const matched = matchTestTiersForPaths(loadedContract.config, [...changes]);
    tiersContract = {
      rel: loadedContract.rel,
      source: loadedContract.source,
      t0: loadedContract.config.tiers.t0,
      t1: loadedContract.config.tiers.t1,
      matchedT0Domains: matched.t0Domains,
      matchedT1Domains: matched.t1Domains,
      t2Triggered: matched.t2Triggered,
      harness: loadedContract.config.harness,
      budgets: loadedContract.config.budgets
    };
  } else if (loadedContract.exists && !loadedContract.valid) {
    tiersContractError = { rel: loadedContract.rel, error: loadedContract.error || '格式无效' };
  }
  return {
    levels, impacted, fallback, incomplete, reasons: [...reasons], firstRound,
    requiredLater: impacted.filter(file => !first.has(file)), specialties, tests: [...tests.values()],
    ...(tiersContract ? { tiersContract } : {}),
    ...(tiersContractError ? { tiersContractError } : {})
  };
}
