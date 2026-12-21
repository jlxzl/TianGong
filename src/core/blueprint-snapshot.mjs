/** 蓝图的审查和执行共用同一份只读证据。缺项、不稳定或超限时不签发部分摘要。 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { REPO_PROCESS_FILE_REL_PATHS } from './repo-tiangong.mjs';
import { assertManagedFile } from './tiangong-home.mjs';

const RUNTIME = new Set(REPO_PROCESS_FILE_REL_PATHS.flatMap(name => [name, name + '.lock']));
const LOCK = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb|packages\.lock\.json|go\.sum|[^/]+\.lock)$/i;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_PATHS = 10000;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// 普通卫生审计允许回退到局部路径清单，验收不能。保留 NUL 边界和原始拼写，禁止使用外部索引和可写刷新。
function gitReader(root, deadline, { raw = false } = {}) {
  if (!lstatSync(root).isDirectory()) throw new Error();
  const marker = lstatSync(join(root, '.git'));
  if (!marker.isFile() && !marker.isDirectory()) throw new Error();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    // Git for Windows 也识别 /dev/null，但不接受 Node 的 Windows 设备路径。
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0'
  });
  const git = (...args) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error();
    const result = spawnSync('git', ['--no-optional-locks', '-C', root, '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], {
      env, timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024
    });
    // 目录不可读等警告可能伴随零退出码，不能误认作干净工作树。
    if (result.error || result.status !== 0 || result.stderr.length) throw new Error();
    return strictUtf8.decode(result.stdout);
  };
  const top = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '');
  if (!isAbsolute(top) || relative(realpathSync.native(root), realpathSync.native(top))) throw new Error();
  // status 可能调用本地配置的 clean/process 过滤器；不调用工作区指定的外部程序。
  const keys = git('config', '--name-only', '--null', '--list');
  if (/(?:^|\0)filter\.[^\0]+\.(?:clean|process)\0/i.test(keys)) throw new Error();
  if (raw) return git;
  return (...args) => {
    const output = git(...args);
    if (!output) return [];
    if (!output.endsWith('\0')) throw new Error();
    return output.slice(0, -1).split('\0');
  };
}

// 仅为落盘补丁复算本仓库的删除差异，不回放成员命令。多份补丁共用只读检查和时间预算。
export function deletionPatchReader(root, baseHead) {
  const git = gitReader(root, Date.now() + 5000, { raw: true });
  return (file, fromHead) => {
    checkPath(file);
    // 审查时的 HEAD 已随阶段冻结；提交后不能拿移动过的 HEAD 复算。无 HEAD 的命令仍只比较索引。
    if (fromHead && (typeof baseHead !== 'string' || !OID.test(baseHead))) throw new Error('缺少有效的删除基线');
    // 已提交删除后重新出现的未跟踪同名文件不会反映在 git diff 中。
    if (assertManagedFile(root, join(root, file))) throw new Error('删除目标已重新出现');
    return git('--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      ...(fromHead ? [baseHead] : []), '--', file);
  };
}

function checkPath(name) {
  if (/[\\:\x00-\x1f\x7f]/.test(name) || name !== name.trim() ||
      name.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) throw new Error();
}

function manifest(git, { collectTracked = false, baseHead = '' } = {}) {
  const paths = new Set();
  const required = new Set();
  const changed = new Set();
  const tracked = collectTracked ? [] : null;
  const entries = [];
  // -v 的小写、S 分别表示假定未改、跳过工作树。稀疏检出、冲突、链接及子模块均不能证明完整性。
  for (const row of git('ls-files', '-v', '--stage', '-z')) {
    const tab = row.indexOf('\t');
    if (tab < 0 || !/^H 100(?:644|755) [0-9a-f]+ 0$/.test(row.slice(0, tab))) throw new Error();
    const name = row.slice(tab + 1);
    if (collectTracked && !RUNTIME.has(name)) tracked.push(name);
    if (LOCK.test(name) && !RUNTIME.has(name)) paths.add(name);
  }
  // 禁用重命名折叠，移动表现为独立的删除和新增。v2 的普通项含 HEAD 和索引的完整对象号及各层模式。
  const rows = git('status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--no-renames',
    '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none');
  let head;
  const entryByPath = new Map();
  for (const row of rows) {
    if (row.startsWith('# branch.oid ')) {
      head = row.slice('# branch.oid '.length);
      if (head !== '(initial)' && !OID.test(head)) throw new Error();
      continue;
    }
    if (row.startsWith('# branch.')) continue;
    if (row.startsWith('! ')) {
      const name = row.slice(2);
      if (LOCK.test(name) && !RUNTIME.has(name)) {
        paths.add(name);
        required.add(name);
      }
      continue;
    }
    let name;
    let deleted = false;
    if (row.startsWith('? ')) {
      name = row.slice(2);
    } else {
      const match = /^1 ([AMDT.]{2}) N\.\.\. (?:[0-7]{6} ){3}([0-9a-f]+) ([0-9a-f]+) (.+)$/s.exec(row);
      if (!match || !OID.test(match[2]) || !OID.test(match[3])) throw new Error();
      deleted = match[1].includes('D');
      name = match[4];
    }
    if (RUNTIME.has(name)) continue;
    if (!deleted) required.add(name);
    entries.push(row);
    entryByPath.set(name, row);
    paths.add(name);
    changed.add(name);
  }
  // 强制工程相对开工前的提交跟踪差异。纯暂存、提交或跨棒不改变已核实的内容；
  // 索引与工作树同时变化时仍保留两层差异，不能用磁盘内容掩盖将提交的另一个版本。
  if (baseHead && baseHead !== '(initial)') {
    if (!OID.test(baseHead) || !head) throw new Error();
    if (head !== baseHead) {
      git('merge-base', '--is-ancestor', baseHead, head);
      for (const name of git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseHead, head, '--')) {
        if (!RUNTIME.has(name)) { changed.add(name); paths.add(name); }
      }
    }
    entries.length = 0;
    for (const name of [...changed].sort()) {
      const row = entryByPath.get(name);
      const item = row && /^1 [AMD][AMD] /.test(row) ? row : name;
      entryByPath.set(name, item);
      entries.push(item);
    }
  }
  if (!head || paths.size > MAX_PATHS) throw new Error();
  for (const path of paths) checkPath(path);
  return {
    head,
    entries,
    entryByPath,
    tracked: tracked ? tracked.sort() : [],
    paths: [...paths].sort().map(name => [name, required.has(name) || !changed.has(name)]),
    files: [...changed].sort()
  };
}

function stamp(stat) {
  return stat && [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

// 时间戳只用于发现并发写入，不进入可复用摘要；同一内容重写不凭空制造新版本。
function hashFile(path, before, buffer, deadline) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = () => {
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new Error();
    };
    check();
    const hash = createHash('sha256');
    let remaining = Number(before.size);
    let lines = 0, end = 0;
    while (remaining > 0) {
      if (Date.now() > deadline) throw new Error();
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw new Error();
      const chunk = buffer.subarray(0, count);
      hash.update(chunk);
      end = chunk.at(-1);
      for (let pos = chunk.indexOf(10); pos >= 0 && lines <= 500; pos = chunk.indexOf(10, pos + 1)) lines++;
      remaining -= count;
    }
    check();
    return { content: hash.digest('hex'), lines: lines + Number(before.size > 0 && end !== 10) };
  } finally {
    closeSync(fd);
  }
}

const WILDCARD_ALL_SCOPES = new Set(['.', '*', '**', './', './*']);

function normalizeScopePattern(raw) {
  let clean = String(raw || '').trim().replace(/\\/g, '/');
  while (clean.startsWith('./')) clean = clean.slice(2);
  while (clean.includes('/./')) clean = clean.replace(/\/\.\//g, '/');
  clean = clean.replace(/\/+$/, '');
  return clean;
}

function hasWildcardAllScope(list) {
  if (!Array.isArray(list)) return false;
  return list.some((raw) => {
    const clean = normalizeScopePattern(raw);
    if (!clean || WILDCARD_ALL_SCOPES.has(clean)) return true;
    const parts = clean.split('/').filter(Boolean);
    return parts.length > 0 && parts.every((seg) => /^\*+$/.test(seg));
  });
}

function literalScopePrefix(scope) {
  const norm = normalizeScopePattern(scope);
  if (!norm || norm === '.') return '';
  const parts = norm.split('/');
  const prefix = [];
  for (const seg of parts) {
    if (!seg || /[*?[\]{}]/.test(seg)) break;
    prefix.push(seg);
  }
  return prefix.join('/');
}

/**
 * 判定依赖锁文件是否与当前切片目录作用域相关：
 * - 仓库根目录锁文件始终纳入；
 * - 子目录锁文件仅当被本切片直接匹配、位于本切片任一相关文件的祖先目录、或位于本切片目录子树内时才纳入，
 *   避免多语言 monorepo 中无关子项目的锁文件（如前端 pnpm-lock.yaml）误伤后端切片局部快照。
 */
function isLockRelevantToSlice(lockPath, allMatchers, relevantFiles, match) {
  const slash = lockPath.lastIndexOf('/');
  const lockDir = slash >= 0 ? lockPath.slice(0, slash) : '';
  if (!lockDir) return true;
  if (typeof match === 'function' && match(lockPath, allMatchers)) return true;
  const lockLower = lockPath.toLowerCase();
  const lockDirLower = lockDir.toLowerCase();
  const dirPrefixLower = lockDirLower + '/';
  if (relevantFiles.some((f) => {
    const fl = String(f || '').toLowerCase();
    return fl === lockLower || fl.startsWith(dirPrefixLower);
  })) return true;
  for (const raw of allMatchers) {
    const prefixLower = literalScopePrefix(raw).toLowerCase();
    if (!prefixLower) return true;
    if (prefixLower === lockDirLower || prefixLower.startsWith(dirPrefixLower) || lockDirLower.startsWith(prefixLower + '/')) {
      return true;
    }
  }
  return false;
}

function buildScopedManifestSlice(m, match, allMatchers, { includeAllLocks = false } = {}) {
  const relevantChanged = [];
  const relevantEntries = [];
  const lockPaths = [];
  const lockEntries = [];
  const unrelatedChanged = [];

  for (const name of m.files) {
    if (match(name, allMatchers)) {
      relevantChanged.push(name);
      const entry = m.entryByPath.get(name);
      if (entry) relevantEntries.push(entry);
    } else {
      unrelatedChanged.push(name);
    }
  }
  const relevantTracked = m.tracked.filter((name) => match(name, allMatchers));
  const relevantFiles = [...relevantChanged, ...relevantTracked];
  for (const [name, required] of m.paths) {
    if (LOCK.test(name) && !RUNTIME.has(name) && (includeAllLocks || isLockRelevantToSlice(name, allMatchers, relevantFiles, match))) {
      lockPaths.push([name, required]);
      const entry = m.entryByPath.get(name);
      if (entry) lockEntries.push(entry);
    }
  }
  const requiredMap = new Map(m.paths);
  const pathSet = new Set([...relevantChanged, ...relevantTracked, ...lockPaths.map(([n]) => n)]);
  const paths = [...pathSet].sort().map((name) => {
    const isChanged = m.entryByPath.has(name);
    const req = requiredMap.has(name) ? requiredMap.get(name) : !isChanged;
    return [name, req];
  });
  return {
    head: m.head,
    relevantChanged: relevantChanged.sort(),
    relevantTracked: relevantTracked.sort(),
    relevantEntries: relevantEntries.sort(),
    lockEntries: lockEntries.sort(),
    unrelatedChanged: unrelatedChanged.sort(),
    paths
  };
}

/**
 * 切片层局部快照：仅覆盖该切片的 writeScopes、只读 inputs、关联契约文件、依赖锁、HEAD 与验收定义；
 * 同仓无关切片的并发写入不会导致本切片摘要假失效；范围不可枚举或通配全仓时保守退回全仓快照。
 */
export function captureScopedBlueprintSnapshot(workspaceRoot, {
  scopes = [],
  inputs = [],
  contractFiles = [],
  environment = '',
  commands = [],
  approvalHash = '',
  coverageRequirements = [],
  baseHead = '',
  includeAllLocks = false,
  match
} = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isAbsolute(workspaceRoot) ||
        typeof environment !== 'string' || !Array.isArray(commands) || commands.some(cmd => typeof cmd !== 'string') ||
        typeof approvalHash !== 'string' || !Array.isArray(coverageRequirements)) {
      return { ok: false, reason: '工作区、切片范围或验证命令格式不明确' };
    }
    const cleanScopes = Array.isArray(scopes) ? scopes.map(s => String(s || '').trim()).filter(Boolean) : [];
    const cleanInputs = Array.isArray(inputs) ? inputs.map(s => String(s || '').trim()).filter(Boolean) : [];
    const cleanContracts = Array.isArray(contractFiles) ? contractFiles.map(s => String(s || '').trim()).filter(Boolean) : [];
    const allMatchers = [...new Set([...cleanScopes, ...cleanInputs, ...cleanContracts])];

    const mustFallbackFull = typeof match !== 'function' ||
      allMatchers.length === 0 ||
      hasWildcardAllScope(allMatchers);
    if (mustFallbackFull) {
      const full = captureBlueprintSnapshot(workspaceRoot, {
        environment: createHash('sha256').update(JSON.stringify([environment, approvalHash, coverageRequirements])).digest('hex'),
        commands, baseHead
      });
      if (!full.ok) return full;
      const restrict = typeof match === 'function' && allMatchers.length > 0;
      const inputs = [...cleanInputs, ...cleanContracts];
      return {
        ...full,
        scopedDigest: full.digest,
        scopedFiles: restrict ? full.files.filter(name => match(name, cleanScopes)) : full.files,
        inputVersions: restrict ? Object.fromEntries(Object.entries(full.versions).filter(([name]) => match(name, inputs))) : {},
        unrelatedChangedFiles: restrict ? full.files.filter(name => !match(name, allMatchers)) : [],
        isFullFallback: true
      };
    }

    const root = resolve(workspaceRoot);
    const deadline = Date.now() + 5000;
    const git = gitReader(root, deadline);
    const rawFirst = manifest(git, { collectTracked: true, baseHead });
    const first = buildScopedManifestSlice(rawFirst, match, allMatchers, { includeAllLocks });
    if (first.paths.length > MAX_PATHS) throw new Error();
    for (const [name] of first.paths) checkPath(name);

    const hash = createHash('sha256');
    hash.update(JSON.stringify([
      baseHead || first.head,
      first.relevantEntries,
      first.lockEntries,
      approvalHash,
      cleanScopes,
      cleanInputs,
      cleanContracts,
      environment,
      commands,
      coverageRequirements
    ]));

    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    const stamps = new Map();
    const revisions = new Map();
    const deletedFiles = [];
    const lineCounts = new Map();
    const fileBytes = new Map();

    for (const [name, required] of first.paths) {
      const filePath = join(root, name);
      const before = assertManagedFile(root, filePath, { bigint: true });
      if (required && !before) throw new Error();
      if (!before) deletedFiles.push(name);
      stamps.set(filePath, stamp(before));
      const sizeBytes = Number(before?.size || 0);
      fileBytes.set(name, sizeBytes);
      bytes += sizeBytes;
      if (bytes > MAX_BYTES || Date.now() > deadline) throw new Error();
      const info = before ? hashFile(filePath, before, buffer, deadline) : null;
      const content = info?.content ?? null;
      lineCounts.set(name, info?.lines || 0);
      const record = JSON.stringify([name, Number(before?.mode || 0), content]);
      hash.update(record);
      revisions.set(name, createHash('sha256').update(record).digest('hex'));
    }

    // 补采声明在 inputs/contractFiles 中、但被 .gitignore 忽略的字面只读参考文件（如 .tiangong/design-system.md）：
    // 它们不并入 scopedDigest（保持与历史已验收切片的字节级兼容），但仍做双遍稳定性哈希并纳入 dependencies 与 review.context，
    // 防止因被 Git 忽略导致 snapshot.review.complete 恒为 false 而彻底废掉全切片增量复审。
    const normCase = (s) => (process.platform === 'win32' ? String(s || '').toLowerCase() : String(s || ''));
    const runtimeNormSet = new Set([...RUNTIME].map(normCase));
    const revisionsNormSet = new Set([...revisions.keys()].map(normCase));
    const seenIgnoredNormSet = new Set();
    const inputMatchers = [...new Set([...cleanInputs, ...cleanContracts])];
    const ignoredInputFiles = [];
    for (const spec of inputMatchers) {
      const specNorm = normCase(spec);
      if (/[*?[{]/.test(spec) || isAbsolute(spec) || runtimeNormSet.has(specNorm) || revisionsNormSet.has(specNorm) || seenIgnoredNormSet.has(specNorm)) continue;
      try { checkPath(spec); } catch { continue; }
      const filePath = join(root, spec);
      let lst;
      try {
        lst = lstatSync(filePath);
      } catch {
        continue;
      }
      // 跳过目录、符号链接等非普通文件，避免字面目录 inputs（如 "docs/specs"）触发 assertManagedFile 抛错阻断快照
      if (!lst.isFile()) continue;
      let before;
      try {
        before = assertManagedFile(root, filePath, { bigint: true });
      } catch {
        continue;
      }
      if (!before) continue;
      seenIgnoredNormSet.add(specNorm);
      const sizeBytes = Number(before.size || 0);
      bytes += sizeBytes;
      if (bytes > MAX_BYTES || Date.now() > deadline) throw new Error();
      let info;
      try {
        info = hashFile(filePath, before, buffer, deadline);
      } catch (err) {
        if (err && ['EACCES', 'EPERM', 'ENOENT'].includes(err.code)) {
          bytes -= sizeBytes;
          continue;
        }
        throw err;
      }
      stamps.set(filePath, stamp(before));
      const record = JSON.stringify([spec, Number(before.mode || 0), info?.content ?? null]);
      const rev = createHash('sha256').update(record).digest('hex');
      ignoredInputFiles.push([spec, rev]);
    }

    const rawSecond = manifest(git, { collectTracked: true, baseHead });
    const second = buildScopedManifestSlice(rawSecond, match, allMatchers, { includeAllLocks });
    if (JSON.stringify([second.head, second.relevantEntries, second.lockEntries, second.relevantTracked]) !==
        JSON.stringify([first.head, first.relevantEntries, first.lockEntries, first.relevantTracked])) {
      throw new Error();
    }
    for (const [filePath, expected] of stamps) {
      if (Date.now() > deadline || stamp(assertManagedFile(root, filePath, { bigint: true })) !== expected) {
        throw new Error();
      }
    }

    if (first.head !== '(initial)') {
      for (const row of git('diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-cr-at-eol', baseHead || 'HEAD', '--')) {
        const [added, removed, file] = row.split('\t');
        if (lineCounts.has(file)) lineCounts.set(file, added === '-' ? 501 : Math.max(0, Number(added) - Number(removed)));
      }
    }

    // 依赖契约参与稳定性指纹和只读索引，不能因此成为本片作者需要再次认领的变更。
    const scopedFiles = first.relevantChanged.filter(name => match(name, cleanScopes));
    const inputVersions = new Map();
    const dependencies = [];
    const reviewVersions = new Map();
    for (const [name, rev] of revisions.entries()) {
      const input = inputMatchers.length > 0 && match(name, inputMatchers);
      if (input) inputVersions.set(name, rev);
      if (input || LOCK.test(name)) dependencies.push(name);
      // 读回磁盘文件无法证明暂存区的另一版。逐文件比较须包含与局部摘要相同的 Git 层次。
      const entry = rawFirst.entryByPath.get(name);
      reviewVersions.set(name, entry ? createHash('sha256').update(JSON.stringify([rev, entry])).digest('hex') : rev);
    }
    for (const [name, rev] of ignoredInputFiles) {
      inputVersions.set(name, rev);
      dependencies.push(name);
      reviewVersions.set(name, rev);
    }
    const scopedDigest = hash.digest('hex');
    const scopedContext = createHash('sha256').update(JSON.stringify([
      baseHead || first.head,
      approvalHash,
      cleanScopes,
      cleanInputs,
      cleanContracts,
      environment,
      commands,
      coverageRequirements
    ])).digest('hex');
    const targets = new Set(scopedFiles);
    return {
      ok: true, head: first.head, baseHead: baseHead || first.head,
      digest: scopedDigest,
      scopedDigest,
      scopedContext,
      files: first.relevantChanged, deletedFiles,
      scopedFiles,
      versions: Object.fromEntries(revisions.entries()),
      layeredVersions: Object.fromEntries(reviewVersions.entries()),
      inputVersions: Object.fromEntries(inputVersions),
      review: {
        dependencies,
        context: createHash('sha256').update(JSON.stringify([
          baseHead || first.head, environment, commands, approvalHash, coverageRequirements,
          cleanScopes, cleanInputs, cleanContracts, dependencies.map(name => reviewVersions.get(name)),
          [...reviewVersions].filter(([name]) => !targets.has(name))
        ])).digest('hex'),
        versions: Object.fromEntries(scopedFiles.map(name => [name, reviewVersions.get(name)])),
        complete: !first.relevantEntries.some(entry => /^1 [AMD][AMD] /.test(entry)) &&
          inputMatchers.every(scope => dependencies.some(name => match(name, [scope])))
      },
      unrelatedChangedFiles: first.unrelatedChanged,
      lineCounts: Object.fromEntries(lineCounts.entries()),
      fileBytes: Object.fromEntries(fileBytes.entries()),
      isFullFallback: false
    };
  } catch {
    return { ok: false, reason: '无法取得稳定、完整的切片局部快照证据，请重新核验' };
  }
}

export function captureBlueprintSnapshot(workspaceRoot, { environment = '', commands = [], baseHead = '' } = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isAbsolute(workspaceRoot) ||
        typeof environment !== 'string' || !Array.isArray(commands) || commands.some(cmd => typeof cmd !== 'string')) {
      return { ok: false, reason: '工作区、验证环境或命令格式不明确' };
    }
    const root = resolve(workspaceRoot);
    const deadline = Date.now() + 5000;
    const git = gitReader(root, deadline);
    const first = manifest(git, { baseHead });
    const hash = createHash('sha256');
    hash.update(JSON.stringify([baseHead || first.head, first.entries, environment, commands]));
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    const stamps = new Map();
    const revisions = [];
    const deletedFiles = [];
    const lineCounts = new Map();
    const fileBytes = new Map();
    for (const [name, required] of first.paths) {
      const path = join(root, name);
      const before = assertManagedFile(root, path, { bigint: true });
      if (required && !before) throw new Error();
      if (!before) deletedFiles.push(name);
      stamps.set(path, stamp(before));
      const sizeBytes = Number(before?.size || 0);
      fileBytes.set(name, sizeBytes);
      bytes += sizeBytes;
      if (bytes > MAX_BYTES || Date.now() > deadline) throw new Error();
      // 删除也要明确编码；暂存删除后同名重建时，索引删除和磁盘内容均不可丢。
      const info = before ? hashFile(path, before, buffer, deadline) : null;
      const content = info?.content ?? null;
      lineCounts.set(name, info?.lines || 0);
      const record = JSON.stringify([name, Number(before?.mode || 0), content]);
      hash.update(record);
      revisions.push(createHash('sha256').update(record).digest('hex'));
    }
    const second = manifest(git, { baseHead });
    if (JSON.stringify([second.head, second.entries, second.paths, second.files]) !==
        JSON.stringify([first.head, first.entries, first.paths, first.files])) throw new Error();
    for (const [path, expected] of stamps) {
      if (Date.now() > deadline || stamp(assertManagedFile(root, path, { bigint: true })) !== expected) throw new Error();
    }
    // 有基线时按 Git 增量计数；新文件、二进制和初始仓库采用保守上界，不放过应终审的大波次。
    if (first.head !== '(initial)') {
      for (const row of git('diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-cr-at-eol', baseHead || 'HEAD', '--')) {
        const [added, removed, file] = row.split('\t');
        if (lineCounts.has(file)) lineCounts.set(file, added === '-' ? 501 : Math.max(0, Number(added) - Number(removed)));
      }
    }
    const versions = Object.fromEntries(first.paths.map(([name], i) => [name, revisions[i]]));
    return {
      ok: true, head: first.head, baseHead: baseHead || first.head, digest: hash.digest('hex'),
      files: first.files, deletedFiles, versions,
      lineCounts: Object.fromEntries(lineCounts),
      fileBytes: Object.fromEntries(fileBytes)
    };
  } catch {
    // 不回传异常正文：Git、系统错误和路径都可能夹带敏感输入。
    return { ok: false, reason: '无法取得完整、稳定的 Git 工作树证据，请重新核验' };
  }
}

/**
 * 采集只读变更锚点（仅返回行段与增删行数，绝不回传源码正文，防凭据泄露）。
 * 供审查简报明确区分本次改动行（[INTRODUCED] 焦点）与存量上下文。
 */
export function captureReviewDiffAnchors(workspaceRoot, files = [], { baseHead = '' } = {}) {
  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isAbsolute(workspaceRoot)) return {};
    const list = Array.isArray(files) ? [...new Set(files.filter(f => typeof f === 'string' && f.trim()))].slice(0, 200) : [];
    if (!list.length) return {};
    for (const f of list) checkPath(f);
    const root = resolve(workspaceRoot);
    const deadline = Date.now() + 3000;
    const git = gitReader(root, deadline, { raw: true });
    const head = git('rev-parse', '--verify', 'HEAD').replace(/\r?\n$/, '');
    const compareBase = (typeof baseHead === 'string' && OID.test(baseHead)) ? baseHead : (OID.test(head) ? 'HEAD' : '');
    const anchors = {};
    const trackedSet = new Set();
    if (compareBase) {
      const trackedRaw = git('-c', 'core.quotepath=false', '--literal-pathspecs', 'ls-files', '-z', '--', ...list);
      for (const item of trackedRaw.split('\0').filter(Boolean)) trackedSet.add(item);
      const numstatRaw = git('-c', 'core.quotepath=false', '--literal-pathspecs', 'diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-cr-at-eol', compareBase, '--', ...list);
      for (const row of numstatRaw.split('\0').filter(Boolean)) {
        const parts = row.split('\t');
        if (parts.length < 3) continue;
        const isBinary = parts[0] === '-';
        const added = isBinary ? 0 : Math.max(0, Number(parts[0]) || 0);
        const removed = isBinary ? 0 : Math.max(0, Number(parts[1]) || 0);
        const file = parts.slice(2).join('\t');
        anchors[file] = { added, removed, hunks: [], moreHunks: 0, isNewFile: false, ...(isBinary ? { isBinary: true } : {}) };
      }
      const patchRaw = git('-c', 'core.quotepath=false', '--literal-pathspecs', 'diff', '--unified=0', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-cr-at-eol', compareBase, '--', ...list);
      const anchorKeys = Object.keys(anchors);
      let currentFile = '';
      let headerFile = '';
      let pendingNewFile = false;
      let pendingOldFile = '';
      let currentIsDeleted = false;
      for (const line of patchRaw.split(/\r?\n/)) {
        if (line.startsWith('diff --git ')) {
          currentFile = '';
          headerFile = anchorKeys.find(f => line === `diff --git a/${f} b/${f}`) || '';
          pendingNewFile = false;
          pendingOldFile = '';
          currentIsDeleted = false;
          continue;
        }
        if (line.startsWith('new file mode ')) {
          pendingNewFile = true;
          if (headerFile && anchors[headerFile]) anchors[headerFile].isNewFile = true;
          continue;
        }
        if (line === '--- /dev/null') {
          pendingNewFile = true;
          pendingOldFile = '';
          continue;
        }
        if (line.startsWith('--- a/')) {
          pendingNewFile = false;
          pendingOldFile = line.slice(6);
          continue;
        }
        if (line === '+++ /dev/null') {
          currentFile = pendingOldFile;
          currentIsDeleted = Boolean(currentFile);
          pendingNewFile = false;
          if (currentFile) {
            if (!anchors[currentFile]) {
              anchors[currentFile] = { added: 0, removed: 0, hunks: [], moreHunks: 0, isNewFile: false, isDeletedFile: true };
            } else {
              anchors[currentFile].isDeletedFile = true;
            }
          }
          continue;
        }
        if (line.startsWith('+++ b/')) {
          currentFile = line.slice(6);
          currentIsDeleted = false;
          if (currentFile) {
            if (!anchors[currentFile]) {
              anchors[currentFile] = { added: 0, removed: 0, hunks: [], moreHunks: 0, isNewFile: pendingNewFile };
            } else if (pendingNewFile) {
              anchors[currentFile].isNewFile = true;
            }
          }
          pendingNewFile = false;
          continue;
        }
        if (currentFile && line.startsWith('@@ ')) {
          const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
          if (!m) continue;
          const oldStart = Number(m[1]);
          const oldCount = m[2] === undefined ? 1 : Number(m[2]);
          const newStart = Number(m[3]);
          const newCount = m[4] === undefined ? 1 : Number(m[4]);
          let range;
          if (currentIsDeleted || newCount === 0) {
            range = oldCount <= 1 ? `del@L${oldStart}` : `del@L${oldStart}-L${oldStart + oldCount - 1}`;
          } else {
            range = newCount === 1 ? `L${newStart}` : `L${newStart}-L${newStart + newCount - 1}`;
          }
          const rec = anchors[currentFile];
          if (!rec) continue;
          if (rec.hunks.length < 8) rec.hunks.push(range);
          else rec.moreHunks += 1;
        }
      }
    }
    // 对 --ignore-cr-at-eol 下内容零增删的已跟踪文本文件标注为纯行尾/模式变化，防止误判为未跟踪新建文件全量翻红
    for (const rec of Object.values(anchors)) {
      if (!rec.isBinary && !rec.isNewFile && !rec.isDeletedFile && rec.added === 0 && rec.removed === 0 && rec.hunks.length === 0) {
        rec.hunks = ['仅行尾/模式变化'];
      }
      delete rec.isBinary;
    }
    // 未跟踪新建文件不出现在 git diff 中，按磁盘总行数标记为全文件新增锚点
    for (const file of list) {
      if (anchors[file]) continue;
      if (trackedSet.has(file)) {
        anchors[file] = { added: 0, removed: 0, hunks: ['仅行尾/模式变化'], moreHunks: 0, isNewFile: false };
        continue;
      }
      const abs = join(root, file);
      const st = assertManagedFile(root, abs, { bigint: true });
      if (!st) continue;
      const size = Number(st.size || 0);
      if (size > 4 * 1024 * 1024) {
        anchors[file] = { added: 0, removed: 0, hunks: ['新文件'], moreHunks: 0, isNewFile: true };
        continue;
      }
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, size)));
      const info = hashFile(abs, st, buf, Date.now() + 1000);
      const total = info.lines || 0;
      anchors[file] = {
        added: total,
        removed: 0,
        hunks: total > 0 ? [`L1-L${total}`] : [],
        moreHunks: 0,
        isNewFile: true
      };
    }
    return anchors;
  } catch {
    return {};
  }
}
