/**
 * 天工（TianGong）参考对标仓库追踪（repo-watch）模块与 CLI 单元测试
 * 纯本地零外网（注入 mock fetchImpl），严禁污染真实 ~/.tiangong 与工作区
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRepoWatchCli } from '../src/cli/repo-watch-cli.mjs';
import { CLI_EXIT_CODES } from '../src/core/cli-contract.mjs';
import { auditSkillPaths } from '../src/core/skill-static-audit.mjs';
import { matchesWatchPaths, validateProxyUrl } from '../src/modules/repo-watch/checker.mjs';
import {
  ensureGitLocalExclude,
  getProjectWatchPath,
  loadExternalManifestReadOnly,
  validateAndNormalizeRepoEntry
} from '../src/modules/repo-watch/store.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDirs = [];

function makeTempDir(prefix = 'tg-rwatch-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSink() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); },
    text() { return buf; }
  };
}

function makeMockFetch(routes) {
  return async (url) => {
    const pathname = new URL(url).pathname + new URL(url).search;
    const hit = routes[pathname] ?? routes[new URL(url).pathname];
    if (!hit) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'Not Found' }) };
    }
    const status = hit.status || 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(hit.body ?? hit)
    };
  };
}

test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('隐私与安全防线：拦截明文凭据、个人绝对路径、私密内网 URL 与路径穿越', () => {
  const sha = 'a'.repeat(40);
  const fakeTok = 'ghp_' + 'x1y2z3a4b5c6d7e8f9g0h1i2j3k4';
  const fakeWin = 'C:' + '\\Users\\' + 'sample_dev\\private';
  const fakeLan = 'http://' + '192.168.10.5:9000/org/repo';

  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    base_sha: sha,
    watch_focus: `token=${fakeTok}`
  }), /凭据/);

  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    base_sha: sha,
    origin_note: fakeWin
  }), /个人绝对路径/);

  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    base_sha: sha,
    origin_note: fakeLan
  }), /私密内网/);

  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    base_sha: sha,
    tracked_paths: ['../secret']
  }), /相对路径/);

  // 反向安全回归：dot-segment 仓库路径穿越、IPv6/标点结尾内网 URL、branch Bidi 与 curl 代理配置注入
  assert.throws(() => validateAndNormalizeRepoEntry({ repo: '../user', base_sha: sha }), /路径穿越/);
  assert.throws(() => validateAndNormalizeRepoEntry({ repo: 'acme/..', base_sha: sha }), /路径穿越/);
  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    base_sha: sha,
    origin_note: '参见 http://192.168.1.10:8080?x=1，内部地址'
  }), /私密内网/);
  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    base_sha: sha,
    origin_note: 'http://[::1]:8080/api'
  }), /私密内网/);
  assert.throws(() => validateAndNormalizeRepoEntry({
    repo: 'acme/demo',
    branch: 'main\u202E',
    base_sha: sha
  }), /Bidi/);
  assert.throws(() => validateProxyUrl('http://127.0.0.1:8080\nurl = "https://evil.example"'), /非法字符/);
  assert.throws(() => validateProxyUrl('file:///etc/passwd'), /不支持的代理协议/);
});

test('ensureGitLocalExclude：Git worktree 写入 <commondir>/info/exclude 且重复调用幂等，恶意 gitdir 被拒', () => {
  const base = makeTempDir('tg-rwatch-wt-');
  const mainGit = join(base, 'main-repo', '.git');
  const wtGit = join(mainGit, 'worktrees', 'feat-a');
  const wtDir = join(base, 'wt-a');
  mkdirSync(join(mainGit, 'objects'), { recursive: true });
  writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  mkdirSync(wtGit, { recursive: true });
  writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/feat-a\n', 'utf8');
  writeFileSync(join(wtGit, 'commondir'), '../..\n', 'utf8');
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGit}\n`, 'utf8');

  const r1 = ensureGitLocalExclude(wtDir);
  assert.equal(r1.applied, true);
  assert.equal(r1.alreadyPresent, false);
  assert.equal(resolve(r1.excludePath), resolve(join(mainGit, 'info', 'exclude')));
  const r2 = ensureGitLocalExclude(wtDir);
  assert.equal(r2.applied, true);
  assert.equal(r2.alreadyPresent, true);

  // 非 Git 任意目录指向应被拦截
  const evilWs = join(base, 'evil-ws');
  const nonGitDir = join(base, 'not-a-git-dir');
  mkdirSync(evilWs, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(evilWs, '.git'), `gitdir: ${nonGitDir}\n`, 'utf8');
  const r3 = ensureGitLocalExclude(evilWs);
  assert.equal(r3.applied, false);
  assert.equal(r3.reason, 'invalid_gitdir');
});

test('CLI 异常边界：HTTP 403 报错暴露、--offline 登记与不存在 id 的 check 告警', async () => {
  const ws = makeTempDir('tg-rwatch-err-');
  const tgHome = makeTempDir('tg-rwatch-err-home-');
  const sha = 'c'.repeat(40);

  // --offline 建档（零网络）
  const offSink = makeSink();
  const offCode = await runRepoWatchCli([
    'add', 'org/offline-repo',
    '--workspace', ws,
    '--offline',
    '--sha', sha,
    '--json'
  ], { stream: offSink, tiangongHome: tgHome });
  assert.equal(offCode, CLI_EXIT_CODES.OK);
  assert.equal(JSON.parse(offSink.text()).entry.base_sha, sha);

  // check 不存在 id 报告警
  const missSink = makeSink();
  const missCode = await runRepoWatchCli([
    'check', 'nonexistent-id',
    '--workspace', ws,
    '--strict-exit',
    '--json'
  ], { stream: missSink, tiangongHome: tgHome, fetchImpl: makeMockFetch({}), token: '' });
  assert.equal(missCode, CLI_EXIT_CODES.OK_WITH_WARNINGS);

  // check 遇到 403 限流如实返回 error 状态与退出码 1（--strict-exit）
  const errFetch = makeMockFetch({
    '/repos/org/offline-repo/branches/main': { status: 403, body: { message: 'API rate limit exceeded' } }
  });
  const errSink = makeSink();
  const errCode = await runRepoWatchCli([
    'check', '--workspace', ws, '--strict-exit', '--json'
  ], { stream: errSink, tiangongHome: tgHome, fetchImpl: errFetch, token: '' });
  assert.equal(errCode, CLI_EXIT_CODES.ERROR);
  assert.equal(JSON.parse(errSink.text()).summary.errors, 1);
});

test('matchesWatchPaths：先 exclude 再 track，支持目录前缀与精确路径', () => {
  assert.equal(matchesWatchPaths('src/rag/search.ts', ['src/rag/', 'src/cli/'], ['guides/']), true);
  assert.equal(matchesWatchPaths('guides/css/dialog.md', ['src/rag/'], ['guides/']), false);
  assert.equal(matchesWatchPaths('src/rag/fixtures/a.json', ['src/rag/'], ['src/rag/fixtures/']), false);
  assert.equal(matchesWatchPaths('README.md', [], ['guides/']), true);
});

test('CLI 全链路：add(项目默认 .tiangong/repo-watch.json + --local) -> list -> check -> mark-checked -> remove', async () => {
  const ws = makeTempDir('tg-rwatch-ws-');
  const tgHome = makeTempDir('tg-rwatch-home-');
  mkdirSync(join(ws, '.git', 'info'), { recursive: true });

  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const mockFetch = makeMockFetch({
    '/repos/org/target': { default_branch: 'main' },
    '/repos/org/target/branches/main': {
      commit: { sha: sha1, commit: { committer: { date: '2026-12-20T00:00:00Z' } } }
    }
  });

  // 1. add --local
  const addSink = makeSink();
  const addCode = await runRepoWatchCli([
    'add', 'https://github.com/org/target',
    '--workspace', ws,
    '--kind', 'framework',
    '--track', 'src/core/,src/cli/',
    '--exclude', 'docs/,fixtures/',
    '--focus', '关注静态扫描与 CLI 契约',
    '--local',
    '--text'
  ], { stream: addSink, tiangongHome: tgHome, fetchImpl: mockFetch, token: '' });

  assert.equal(addCode, CLI_EXIT_CODES.OK);
  const projectManifest = getProjectWatchPath(ws);
  assert.ok(existsSync(projectManifest), '项目级清单应默认落在 <项目>/.tiangong/repo-watch.json');
  const excludeContent = readFileSync(join(ws, '.git', 'info', 'exclude'), 'utf8');
  assert.match(excludeContent, /\.tiangong\/repo-watch\.json/);

  // 2. list
  const listSink = makeSink();
  await runRepoWatchCli(['list', '--workspace', ws, '--json'], { stream: listSink, tiangongHome: tgHome });
  const listed = JSON.parse(listSink.text());
  assert.equal(listed.count, 1);
  assert.equal(listed.entries[0].base_sha, sha1);

  // 3. check（模拟上游仅有噪音变更 -> no_relevant_changes）
  const noiseFetch = makeMockFetch({
    '/repos/org/target/branches/main': {
      commit: { sha: sha2, commit: { committer: { date: '2026-12-24T00:00:00Z' } } }
    },
    [`/repos/org/target/compare/${sha1}...main`]: {
      ahead_by: 1,
      commits: [{ sha: sha2, commit: { message: 'docs: fix typo', committer: { date: '2026-12-24T00:00:00Z' } } }],
      files: [{ filename: 'docs/readme.md', status: 'modified', additions: 1, deletions: 1 }]
    },
    '/repos/org/target/releases?per_page=5': []
  });
  const noiseSink = makeSink();
  await runRepoWatchCli(['check', '--workspace', ws, '--json'], {
    stream: noiseSink, tiangongHome: tgHome, fetchImpl: noiseFetch, token: ''
  });
  const noiseReport = JSON.parse(noiseSink.text());
  assert.equal(noiseReport.summary.noRelevantChanges, 1);
  assert.equal(noiseReport.summary.hasUpdates, 0);

  // 4. check（命中 src/core + 新 release -> has_updates）
  const updateFetch = makeMockFetch({
    '/repos/org/target/branches/main': {
      commit: { sha: sha2, commit: { committer: { date: '2026-12-25T00:00:00Z' } } }
    },
    [`/repos/org/target/compare/${sha1}...main`]: {
      ahead_by: 2,
      commits: [{ sha: sha2, commit: { message: 'feat: add keepWhen rubric', committer: { date: '2026-12-25T00:00:00Z' } } }],
      files: [
        { filename: 'docs/ignore.md', status: 'modified', additions: 5, deletions: 0 },
        { filename: 'src/core/audit.ts', status: 'modified', additions: 12, deletions: 2, patch: '@@ -1 +1 @@\n+keepWhen' }
      ]
    },
    '/repos/org/target/releases?per_page=5': [
      { tag_name: 'v2.0.0', name: 'v2.0.0', published_at: '2026-12-25T00:00:00Z', body: 'New rubric engine' }
    ]
  });
  const checkSink = makeSink();
  const checkCode = await runRepoWatchCli(['check', '--workspace', ws, '--diff', '--text', '--strict-exit'], {
    stream: checkSink, tiangongHome: tgHome, fetchImpl: updateFetch, token: ''
  });
  assert.equal(checkCode, CLI_EXIT_CODES.OK_WITH_WARNINGS);
  assert.match(checkSink.text(), /\[有更新\]/);
  assert.match(checkSink.text(), /v2\.0\.0/);
  assert.match(checkSink.text(), /src\/core\/audit\.ts/);
  assert.doesNotMatch(checkSink.text(), /docs\/ignore\.md/);

  // 5. mark-checked 推进节点并追加 adopted
  const markSink = makeSink();
  await runRepoWatchCli([
    'mark-checked', 'target',
    '--workspace', ws,
    '--adopt', 'keepWhen 复核契约',
    '--json'
  ], { stream: markSink, tiangongHome: tgHome, fetchImpl: updateFetch, token: '' });
  const marked = JSON.parse(markSink.text());
  assert.equal(marked.updated.length, 1);
  assert.equal(marked.updated[0].newSha, sha2);

  // 6. remove
  const rmSink = makeSink();
  await runRepoWatchCli(['remove', 'target', '--workspace', ws, '--json'], { stream: rmSink, tiangongHome: tgHome });
  assert.equal(JSON.parse(rmSink.text()).removed, true);
});

test('兼容只读加载市场仓 upstream-sources.json 与新建 repo-watch 技能自检零违规', () => {
  const tmp = makeTempDir();
  const upstreamPath = join(tmp, 'upstream-sources.json');
  writeFileSync(upstreamPath, JSON.stringify({
    schemaVersion: 1,
    plugins: {
      'dev-essentials': {
        skills: {
          'demo-skill': {
            sources: [{
              repo: 'example/upstream-skills',
              branch: 'main',
              base_sha: 'b'.repeat(40),
              base_date: '2026-12-01T00:00:00Z',
              tracked_paths: ['skills/demo/'],
              notes: '追踪核心规范'
            }]
          }
        }
      }
    }
  }, null, 2), 'utf8');

  const items = loadExternalManifestReadOnly(upstreamPath);
  assert.equal(items.length, 1);
  assert.equal(items[0].readOnly, true);
  assert.equal(items[0].repo, 'example/upstream-skills');
  assert.deepEqual(items[0].tracked_paths, ['skills/demo/']);

  const audit = auditSkillPaths([join(repoRoot, 'skills', 'repo-watch')], { workspaceRoot: repoRoot });
  assert.equal(audit.scannedSkills.length, 1);
  assert.equal(audit.summary.total, 0, JSON.stringify(audit.findings, null, 2));
});
