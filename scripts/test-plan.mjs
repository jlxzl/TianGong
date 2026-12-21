// 仅供本仓库开发选测。全量入口直接枚举文件，不依赖 Git 或依赖图。
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { estimates, firstBudget, readHistory } from './test-profile.mjs';
import { normalizeVersionStrippedContent } from '../src/core/test-receipts.mjs';

const quick = [
  'core', 'settings-schema', 'hooks', 'mcp-and-bundle', 'dev-servers-config',
  'memory-model', 'memory-delivery-guards', 'secret-redaction', 'untrusted-fence',
  'ui-safety', 'test-plan'
].map(name => 'test/' + name + '.test.mjs');

const timing = 'test/fresh-env-e2e.test.mjs';
// 离线回放与 v0.22.3 历史旧库迁移专项：npm test 全量照跑，npm run test:t2 按需单跑，日常 related 未直触时自动剥离。
export const t2Specialties = [
  'w2b-replay', 'w2a-rules-replay', 'memory-replay', 'relay-replay',
  'w1-r3-r3db', 'legacy-db-relocation', 'migration-boundaries'
].map(name => `test/${name}.test.mjs`);
const t2Set = new Set(t2Specialties);
const t2DirectSources = [
  /^scripts\/(?:replay-.*|lib\/memory-replay)\.mjs$/,
  /^src\/core\/(?:data-relocation|evolution-db-location|migration-status|product-migration|repo-tiangong)\.mjs$/,
  /^test\/helpers\/legacy-0223-db\.mjs$/
];

// 冷启动按近期日志分档，采到真实文件时间后由本机历史替代。重任务另限并发，避免同时拉起多棵进程树。
const heavy = new Set([
  'dev-servers-supervisor', 'dev-servers-topo', 'w2b-replay', 'engineering-dispatch-v2',
  'blueprint-flow', 'blueprint-regressions', 'blueprint-wave', 'repo-hygiene-audit',
  'review-convergence-v18', 'hooks-cli-git'
].map(name => `test/${name}.test.mjs`));
const DYNAMIC_HEAVY_MS = 25_000;
const cold = new Map([...heavy].map((file, i) => [file, i < 3 ? 50_000 : 35_000]));
cold.set(timing, 9_000);
cold.set('test/hooks.test.mjs', 4_000);
cold.set('test/hooks-cli-git.test.mjs', 15_000);
cold.set('test/blueprint.test.mjs', 3_000);
cold.set('test/settings-panel.test.mjs', 15_000);
cold.set('test/sidecar-bridge.test.mjs', 18_000);
const cpus = availableParallelism();
const envWorkers = Number(process.env.TIANGONG_TEST_WORKERS);
// Windows NTFS + SQLite/子进程高并发会触发 I/O 与进程创建雪崩，默认收敛至甜点并发（可用 TIANGONG_TEST_WORKERS 覆盖）。
const defaultMaxWorkers = process.platform === 'win32'
  ? (cpus >= 24 ? 8 : cpus >= 16 ? 6 : 4)
  : (cpus >= 24 ? 12 : cpus >= 16 ? 10 : 8);
export const workers = Number.isSafeInteger(envWorkers) && envWorkers >= 1
  ? Math.min(envWorkers, Math.max(1, cpus))
  : Math.max(1, Math.min(defaultMaxWorkers, cpus - 1));
const heavyLimit = Math.max(1, Math.min(process.platform === 'win32' ? 3 : 4, Math.floor(workers / 2)));

export function batches(files, history = new Map()) {
  const cost = file => history.get(file) ?? cold.get(file) ?? 0;
  return [
    files.filter(file => file === timing),
    files.filter(file => file !== timing).sort((a, b) => cost(b) - cost(a))
  ].filter(batch => batch.length);
}

export function pools(batch, history = new Map(), { maxWorkers = workers, maxHeavy } = {}) {
  const w = Number.isSafeInteger(maxWorkers) && maxWorkers >= 1 ? maxWorkers : workers;
  const hLimit = Number.isSafeInteger(maxHeavy) && maxHeavy >= 1
    ? Math.min(maxHeavy, Math.max(1, w - 1))
    : (w === workers ? heavyLimit : Math.max(1, Math.min(process.platform === 'win32' ? 3 : 4, Math.floor(w / 2))));
  if (w === 1) return [{ files: batch, concurrency: 1 }];
  const cost = file => history.get(file) ?? cold.get(file) ?? 5_000;
  const sum = list => list.reduce((n, f) => n + cost(f), 0);
  const total = sum(batch);
  const maxIntensiveWork = total * (hLimit / w);
  const intensive = batch.filter(file => heavy.has(file));
  const regular = [];
  let work = sum(intensive);
  // 仅在不超出重池并发占比配额（或重池尚未填满槽位）时动态纳入慢文件，防止过期高并发历史把几十份文件塞入窄重池导致普通池空转。
  for (const file of batch) {
    if (heavy.has(file)) continue;
    const fileCost = history.get(file) ?? 0;
    if (fileCost >= DYNAMIC_HEAVY_MS && (intensive.length < hLimit || work + fileCost <= maxIntensiveWork)) {
      intensive.push(file);
      work += fileCost;
    } else {
      regular.push(file);
    }
  }
  if (!intensive.length) return [{ files: batch, concurrency: w }];
  // 以累计文件耗时分配名额；溢出时总弹出重池中最短项，回流时总优先挑常规池中最短项，同时保留常规池既有的传入优先级顺序。
  const slots = Math.min(hLimit, intensive.length, Math.max(1, Math.ceil(work * w / (total || 1))));
  const maxSlotWork = total * (slots / w);
  intensive.sort((a, b) => cost(b) - cost(a));
  while (intensive.length > slots && work > maxSlotWork) {
    const overflow = intensive.pop();
    work -= cost(overflow);
    regular.push(overflow);
  }
  let slack = maxSlotWork - work;
  while (regular.length > w - slots) {
    let minIdx = -1;
    let minCost = Infinity;
    for (let i = regular.length - 1; i >= 0; i -= 1) {
      const c = cost(regular[i]);
      if (c < minCost) {
        minCost = c;
        minIdx = i;
      }
    }
    if (minIdx < 0 || slack < minCost) break;
    const [file] = regular.splice(minIdx, 1);
    slack -= minCost;
    intensive.push(file);
  }
  return [
    { files: intensive, concurrency: slots },
    { files: regular, concurrency: w - slots }
  ].filter(pool => pool.files.length);
}

export function gitChanges(root) {
  const read = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).split('\0').filter(Boolean);
  return [...new Set([
    ...read('diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'),
    ...read('ls-files', '-z', '--others', '--exclude-standard')
  ])];
}

// 用已有的 esbuild 解析本地 import、再导出和字面量动态导入，仅读取元数据，不执行测试模块。
async function importers(root, files) {
  const { build } = await import('esbuild');
  // 这些入口由构建脚本读取，测试模块不会直接 import。保留其到共享层的依赖边。
  const entries = files.concat([
    'src/ui/app.ts', 'src/sidecar/sidebar-panel.js', 'src/sidecar/session-tabs.js'
  ].filter(file => existsSync(join(root, file))));
  const { metafile } = await build({
    absWorkingDir: root,
    stdin: { contents: entries.map(file => 'import ' + JSON.stringify('./' + file)).join('\n'), resolveDir: root },
    platform: 'node', format: 'esm', packages: 'external', bundle: true, write: false, metafile: true, logLevel: 'silent'
  });
  const reverse = new Map();
  for (const [file, input] of Object.entries(metafile.inputs)) {
    for (const dependency of input.imports) {
      if (dependency.external) continue;
      if (!reverse.has(dependency.path)) reverse.set(dependency.path, new Set());
      reverse.get(dependency.path).add(file);
    }
  }
  return reverse;
}

// 产物、浏览器脚本和静态资源主要经子进程、文件读取或内联加载，需要额外映射。
const indirect = [
  [/^src\/ui\/|^src\/sidecar\/.*\.js$/, /^(ui-|context-|session-|settings-panel|fleet-ui|insights-overview|sidecar-bridge|mcp-and-bundle|w3a-build-sidecar)/],
  [/^src\/hooks\/|^src\/modules\/quota-guard\//, /^(hooks|hooks-cli-git|fresh-env-e2e)\./],
  [/^src\/mcp\//, /^mcp-and-bundle\./],
  [/^src\/sidecar\/.*\.mjs$/, /^(sidecar-bridge|w3a-build-sidecar)\./],
  [/^src\/cli\//, /^(cli-contract-and-output|evolution-cli|blueprint|blueprint-flow|blueprint-regressions|relay|fresh-env-e2e)\./],
  [/^scripts\/replay-memory-evolution\.mjs$/, /^w2b-replay\./],
  [/^scripts\/replay-evolution-labels\.mjs$/, /^w2a-rules-replay\./],
  [/^scripts\/replay-command-guard\.mjs$/, /^w3a-replay\./],
  [/^scripts\/replay-memory\.mjs$/, /^memory-replay\./],
  [/^(README\.md|AGENTS\.md|CHANGELOG\.md|docs\/)/, /^(policy-drift|encoding-guard|mcp-and-bundle)\./]
];

// 广度遍历一次得到关联全集和最短导入距离；只有首轮用距离挑选样本，关联回归仍跑完整并集。
function affectedTests(file, reverse, all) {
  const distance = new Map([[file, 0]]);
  for (const [item, depth] of distance) {
    for (const next of reverse.get(item) || []) if (!distance.has(next)) distance.set(next, depth + 1);
  }
  const modules = [...distance.keys()];
  const patterns = indirect.filter(([source]) => modules.some(item => source.test(item))).map(([, tests]) => tests);
  const matches = all.filter(test => distance.has(test) || patterns.some(re => re.test(test.slice(5))));
  const sameName = 'test/' + basename(file).replace(/\.[^.]+$/, '') + '.test.mjs';
  const rank = test => {
    if (test === file) return 0;
    if (distance.get(test) === 1) return test === sameName ? 1 : 2;
    if (test === sameName) return 3;
    if (distance.has(test)) return distance.get(test) + 2;
    // 同为产物间接命中时，优先测轻量功能，其次重型集成，不让独占的全新环境基准挤掉钩子、CLI 等用例。
    if (test === timing) return Infinity;
    return heavy.has(test) ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER - 2;
  };
  return matches.sort((a, b) => rank(a) - rank(b));
}

// 按实际调度队列估算最长并行路径。独占批单独计时，给构建、选测和启动留出余量。
function fits(files, costs) {
  let elapsed = 5_000;
  for (const batch of batches(files, costs)) {
    let longest = 0;
    for (const pool of pools(batch, costs)) {
      const lanes = Array(pool.concurrency).fill(0);
      for (const file of pool.files) {
        lanes[lanes.indexOf(Math.min(...lanes))] += Math.ceil((costs.get(file) ?? cold.get(file) ?? 6_000) * 1.1);
      }
      longest = Math.max(longest, ...lanes);
    }
    elapsed += longest;
  }
  return elapsed <= firstBudget;
}

function firstRound(scope, queues, costs, reason) {
  // 各改动轮流取最近的直接测试，避免一个共享入口挤掉其它路径。一个慢文件不能吞掉整轮。
  const files = [];
  const seen = new Set();
  for (let i = 0; queues.some(queue => queue.length > i) && files.length < 8; i++) {
    for (const queue of queues) {
      const file = queue[i];
      if (!file || seen.has(file)) continue;
      seen.add(file);
      if (fits([...files, file], costs)) files.push(file);
      if (files.length === 8) break;
    }
  }
  if (!files.length) {
    files.push(seen.values().next().value ?? scope[0]);
    reason += '；无预算内样本，单文件可能超预算';
  }
  const remaining = scope.filter(file => !files.includes(file));
  return { files, remaining, reason: `首轮抽测（非全量，覆盖不足）· ${reason} · 待补验 ${remaining.length} 个文件` };
}

function isVersionOnlyPackageJsonChange(root) {
  try {
    const curText = readFileSync(join(root, 'package.json'), 'utf8');
    const headText = execFileSync('git', ['-C', root, 'show', 'HEAD:package.json'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const a = normalizeVersionStrippedContent('package.json', headText);
    const b = normalizeVersionStrippedContent('package.json', curText);
    if (!(a.kind === 'manifest' && b.kind === 'manifest' && Boolean(a.strippedHash) && a.strippedHash === b.strippedHash)) {
      return false;
    }
    // 若暂存区与 HEAD 存在差异（如暂存了依赖变更又在工作区还原），暂存版本也必须同样满足仅版本号变动，否则 Fail-Closed 回退全量
    try {
      const stagedText = execFileSync('git', ['-C', root, 'show', ':package.json'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      if (stagedText !== headText) {
        const s = normalizeVersionStrippedContent('package.json', stagedText);
        if (!(s.kind === 'manifest' && Boolean(s.strippedHash) && s.strippedHash === a.strippedHash)) {
          return false;
        }
      }
    } catch {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function planTests({ root = process.cwd(), mode = 'full', paths = [], history } = {}) {
  const all = readdirSync(join(root, 'test')).filter(name => name.endsWith('.test.mjs')).sort().map(name => 'test/' + name);
  if (!all.includes(timing)) throw new Error('缺少全新环境端到端测试');
  if (mode === 'full') return { files: all, reason: '全量测试' };
  const smoke = reason => {
    for (const file of quick) if (!all.includes(file)) throw new Error('快速测试文件不存在：' + file);
    return { files: quick, reason };
  };
  if (mode === 'quick') return smoke('快速回归');
  if (mode === 't2') {
    const specialty = all.filter(file => t2Set.has(file));
    return { files: specialty, reason: 'T2 专项（离线回放与历史迁移）' };
  }
  if (mode !== 'first' && mode !== 'related') throw new Error('未知测试模式：' + mode);
  const first = mode === 'first';
  const costs = first ? estimates(history ?? readHistory(root), { targetWorkers: workers }) : null;
  const queues = [];
  const fallback = reason => {
    if (!first) return { files: all, reason: reason + '，执行全量' };
    const sample = quick.filter(file => all.includes(file));
    queues.push(sample.length ? sample : all.filter(file => file !== timing));
    return firstRound(all, queues, costs, reason + '，需全量验证');
  };
  let changes;
  if (paths.length) {
    changes = paths.map(path => relative(root, resolve(root, path.replaceAll('\\', '/'))).replaceAll('\\', '/'));
  } else {
    try { changes = gitChanges(root); }
    catch { return fallback('无法读取 Git 改动'); }
  }
  if (!changes.length) {
    const plan = smoke('工作区无改动，执行快速回归');
    return first ? firstRound(plan.files, [plan.files], costs, '工作区无改动，取快速回归样本') : plan;
  }
  const explicit = all.filter(file => changes.includes(file));
  if (explicit.length) queues.push(explicit);
  const keptT2 = new Set(explicit.filter(file => t2Set.has(file)));
  let unmapped;
  const sources = [];
  for (const file of changes) {
    if (file === 'package.json' && !paths.length && existsSync(join(root, file)) && isVersionOnlyPackageJsonChange(root)) {
      const drift = all.filter(test => test === 'test/policy-drift.test.mjs');
      if (drift.length) {
        queues.push(drift);
        continue;
      }
    }
    if (!file || file === '..' || file.startsWith('../') || !existsSync(join(root, file)) ||
        /^(package(-lock)?\.json|scripts\/(?:test[^/]*|build)\.mjs|test\/helpers\/isolate-tiangong-home\.mjs)$/.test(file)) {
      unmapped ??= '全局配置、删除或未知路径：' + file;
      if (!first) return fallback(unmapped);
      if (/^scripts\/test[^/]*\.mjs$/.test(file)) queues.push(all.filter(test => /^test\/test-(plan|first.*)\.test\.mjs$/.test(test)));
    } else sources.push(file);
  }
  if (sources.length) {
    let reverse;
    try { reverse = await importers(root, all); }
    catch { return fallback('依赖解析失败'); }
    for (const file of sources) {
      const matches = affectedTests(file, reverse, all);
      if (!matches.length) unmapped ??= '没有可靠映射：' + file;
      else {
        queues.push(matches);
        if (t2DirectSources.some(re => re.test(file))) {
          for (const test of matches) if (t2Set.has(test)) keptT2.add(test);
        }
      }
    }
  }
  if (unmapped) return fallback(unmapped);
  const rawSelected = new Set(queues.flat());
  const excludedT2 = all.filter(file => rawSelected.has(file) && t2Set.has(file) && !keptT2.has(file));
  // 极端兜底：仅当剔除 T2 专项后仍有常驻关联测试时才剥离，绝不导致关联回归空跑。
  const canPruneT2 = excludedT2.length > 0 && excludedT2.length < rawSelected.size;
  const excludedSet = canPruneT2 ? new Set(excludedT2) : new Set();
  const prunedQueues = canPruneT2
    ? queues.map(queue => queue.filter(file => !excludedSet.has(file))).filter(queue => queue.length)
    : queues;
  const files = all.filter(file => rawSelected.has(file) && !excludedSet.has(file));
  const t2Note = canPruneT2 ? `，已剥离 ${excludedT2.length} 份 T2 专项（按需运行 npm run test:t2）` : '';
  const reason = `关联测试（${changes.length} 个改动路径${t2Note}）`;
  if (first) {
    return { ...firstRound(files, prunedQueues, costs, reason), excludedT2: canPruneT2 ? excludedT2 : [] };
  }
  return { files, reason, excludedT2: canPruneT2 ? excludedT2 : [] };
}
