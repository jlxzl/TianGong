/**
 * 工作区只读 Git 快照工具（零第三方依赖、零蓝图耦合）
 * 供测试回执（test-receipts）与分层测试诊断共用；缺项、不稳定或超限时 Fail-Closed 返回 ok: false。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { REPO_PROCESS_FILE_REL_PATHS } from './repo-tiangong.mjs';
import { assertManagedFile } from './tiangong-home.mjs';

const RUNTIME = new Set(REPO_PROCESS_FILE_REL_PATHS.flatMap((name) => [name, `${name}.lock`]));
const LOCK = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb|packages\.lock\.json|go\.sum|[^/]+\.lock)$/i;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_PATHS = 10000;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function gitReader(root, deadline, { raw = false } = {}) {
  if (!lstatSync(root).isDirectory()) throw new Error();
  const marker = lstatSync(join(root, '.git'));
  if (!marker.isFile() && !marker.isDirectory()) throw new Error();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0'
  });
  const git = (...args) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error();
    const result = spawnSync(
      'git',
      ['--no-optional-locks', '-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
      {
        env,
        timeout,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024
      }
    );
    if (result.error || result.status !== 0 || result.stderr.length) throw new Error();
    return strictUtf8.decode(result.stdout);
  };
  const top = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '');
  if (!isAbsolute(top) || relative(realpathSync.native(root), realpathSync.native(top))) throw new Error();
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

function checkPath(name) {
  if (
    /[\\:\x00-\x1f\x7f]/.test(name) ||
    name !== name.trim() ||
    name.split('/').some((part) => !part || part === '.' || part === '..' || /^\.git$/i.test(part))
  ) {
    throw new Error();
  }
}

function manifest(git, { baseHead = '' } = {}) {
  const paths = new Set();
  const required = new Set();
  const changed = new Set();
  const entries = [];
  for (const row of git('ls-files', '-v', '--stage', '-z')) {
    const tab = row.indexOf('\t');
    if (tab < 0 || !/^H 100(?:644|755) [0-9a-f]+ 0$/.test(row.slice(0, tab))) throw new Error();
    const name = row.slice(tab + 1);
    if (LOCK.test(name) && !RUNTIME.has(name)) paths.add(name);
  }
  const rows = git(
    'status',
    '--porcelain=v2',
    '-z',
    '--branch',
    '--no-ahead-behind',
    '--no-renames',
    '--untracked-files=all',
    '--ignored=matching',
    '--ignore-submodules=none'
  );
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
  if (baseHead && baseHead !== '(initial)') {
    if (!OID.test(baseHead) || !head) throw new Error();
    if (head !== baseHead) {
      git('merge-base', '--is-ancestor', baseHead, head);
      for (const name of git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseHead, head, '--')) {
        if (!RUNTIME.has(name)) {
          changed.add(name);
          paths.add(name);
        }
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
    paths: [...paths].sort().map((name) => [name, required.has(name) || !changed.has(name)]),
    files: [...changed].sort()
  };
}

function stamp(stat) {
  return stat && [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function hashFile(path, before, buffer, deadline) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = () => {
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new Error();
    };
    check();
    const hash = createHash('sha256');
    let remaining = Number(before.size);
    let lines = 0;
    let end = 0;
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

export function captureWorkspaceSnapshot(workspaceRoot, { environment = '', commands = [], baseHead = '' } = {}) {
  try {
    if (
      typeof workspaceRoot !== 'string' ||
      !workspaceRoot.trim() ||
      !isAbsolute(workspaceRoot) ||
      typeof environment !== 'string' ||
      !Array.isArray(commands) ||
      commands.some((cmd) => typeof cmd !== 'string')
    ) {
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
      const info = before ? hashFile(path, before, buffer, deadline) : null;
      const content = info?.content ?? null;
      lineCounts.set(name, info?.lines || 0);
      const record = JSON.stringify([name, Number(before?.mode || 0), content]);
      hash.update(record);
      revisions.push(createHash('sha256').update(record).digest('hex'));
    }
    const second = manifest(git, { baseHead });
    if (
      JSON.stringify([second.head, second.entries, second.paths, second.files]) !==
      JSON.stringify([first.head, first.entries, first.paths, first.files])
    ) {
      throw new Error();
    }
    for (const [path, expected] of stamps) {
      if (Date.now() > deadline || stamp(assertManagedFile(root, path, { bigint: true })) !== expected) throw new Error();
    }
    if (first.head !== '(initial)') {
      for (const row of git(
        'diff',
        '--numstat',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-cr-at-eol',
        baseHead || 'HEAD',
        '--'
      )) {
        const [added, removed, file] = row.split('\t');
        if (lineCounts.has(file)) lineCounts.set(file, added === '-' ? 501 : Math.max(0, Number(added) - Number(removed)));
      }
    }
    const versions = Object.fromEntries(first.paths.map(([name], i) => [name, revisions[i]]));
    return {
      ok: true,
      head: first.head,
      baseHead: baseHead || first.head,
      digest: hash.digest('hex'),
      files: first.files,
      deletedFiles,
      versions,
      lineCounts: Object.fromEntries(lineCounts),
      fileBytes: Object.fromEntries(fileBytes)
    };
  } catch {
    return { ok: false, reason: '无法取得完整、稳定的 Git 工作树证据，请重新核验' };
  }
}
