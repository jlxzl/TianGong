import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import {
  advanceBlueprintStage,
  checkWriteScopesConflict,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  setBlueprintPaused
} from '../src/core/blueprint.mjs';
import {
  checkSliceDelivery,
  collectBlueprintReceipts,
  readIncrementalReview,
  refreshSliceReviewContextBeforeRepair,
  sliceEvidenceKey,
  verifyStoredDelivery
} from '../src/core/blueprint-evidence.mjs';
import {
  captureReviewDiffAnchors,
  captureScopedBlueprintSnapshot
} from '../src/core/blueprint-snapshot.mjs';
import {
  DEFAULT_PHASE_REVIEW_EXTRA_REPAIR_ROUNDS,
  DEFAULT_PHASE_REVIEW_HARD_REPAIR_ROUNDS,
  engineeringReport,
  resolveSliceRepairLimits
} from '../src/core/engineering-brief.mjs';
import { evaluateBlueprintSchedule } from '../src/core/blueprint-graph.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { getStateKey, markStateKey } from '../src/core/state.mjs';

const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;

function createFixture(t, {
  strategy = 'orthogonal',
  finalAuditScope = 'phase_only',
  tier = 'L1',
  inputs = ['api.txt'],
  preCommittedFiles = {},
  gitignore = ''
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-quota-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [join(workspaceRoot, 'src'), appDataDir, dataDir]) mkdirSync(p, { recursive: true });
  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } }), { dataDir });

  let now = Date.now() - 30_000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());

  const rootLog = join(appDataDir, 'brain', 'root', '.system_generated', 'logs');
  mkdirSync(rootLog, { recursive: true });
  appendFileSync(join(rootLog, 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date(++now).toISOString(),
    content: '<USER_REQUEST>\n启动回归验证\n</USER_REQUEST>'
  }) + '\n');

  const put = (rel, text) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  };

  put('api.txt', 'v1\n');
  if (gitignore) put('.gitignore', gitignore);
  for (const [rel, text] of Object.entries(preCommittedFiles)) put(rel, text);

  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'core.autocrlf', 'false'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'commit', '-m', 'init'], { stdio: 'ignore' });

  const init = initBlueprint({
    version: 3,
    kind: 'engineering',
    reviewScope: 'per_phase',
    projectTitle: '额度与熔断回归测试',
    goal: '验证 CRLF 锚点、只读 diff、分片账本与阶段终审返修分账',
    orchestration: 'swarm',
    envCheck: { checked: true, summary: '隔离环境就绪' },
    phases: [{
      id: 'P1',
      title: '核心验证阶段',
      stages: {
        freeze: { contracts: [] },
        build: {
          waves: [{
            id: 'W1',
            slices: [{
              id: 'S1',
              title: '主业务切片',
              owner: 'eng',
              tier,
              writeScopes: ['src/**'],
              inputs,
              requires: [],
              dependsOn: [],
              verifyCmd: 'npm test'
            }]
          }]
        },
        review: { strategy, invariants: ['核心不变量'], requireCleanFinalAudit: true, finalAuditScope },
        verify: { mode: 'live', entryPoints: ['npm test'], scenarios: ['基础回归'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  }, opts());
  assert.ok(init.ok, JSON.stringify(init.validation || init));
  const current = () => readBlueprint(init.blueprintPath);

  const ensureMember = (id, name = id) => {
    if (id === 'root') return;
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR IGNORE INTO conversation_summaries
        SELECT ?, ?, 'root', 1, 'CASCADE_RUN_STATUS_IDLE', last_modified_time, project_id, workspace_uris
        FROM conversation_summaries WHERE conversation_id='root'`).run(id, name);
    } finally {
      db.close();
    }
  };
  const logDir = (id) => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  const receipt = (id, tool, args, content, model = roles.l1Core, name = id, { truncated = false, exitCode } = {}) => {
    ensureMember(id, name);
    const dirPath = logDir(id);
    mkdirSync(dirPath, { recursive: true });
    const reqTs = new Date(++now).toISOString();
    const resTs = new Date(++now).toISOString();
    appendFileSync(join(dirPath, 'transcript_full.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', model, created_at: reqTs, tool_calls: [{ name: tool, args }] }) + '\n' +
      JSON.stringify({
        type: 'GENERIC', status: 'DONE', created_at: resTs, content,
        ...(truncated ? { truncated_fields: ['content'] } : {}),
        ...(exitCode !== undefined ? { exit_code: exitCode } : {})
      }) + '\n');
  };
  const write = (id, rel, text, model = roles.l1Core, name = id) => {
    put(rel, text);
    receipt(id, 'write_file', { Path: join(workspaceRoot, rel) }, 'Created file.', model, name);
  };
  const review = (name, files, { pass = true, model = roles.codeReviewer, extraToolCalls = [], skipRead = false } = {}) => {
    const bp = current();
    const digest = bp.runtime.sliceEvidence.S1.outputDigest;
    for (const extra of extraToolCalls) {
      receipt(name, extra.tool, extra.args, extra.content, model, name, extra.opts || {});
    }
    if (!skipRead) {
      for (const f of files) {
        const text = readFileSync(join(workspaceRoot, f), 'utf8');
        const total = Math.max(1, text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length);
        receipt(name, 'read_file', { Path: join(workspaceRoot, f) }, `Showing lines 1-${total} of ${total}\n1: ok`, model, name);
      }
    }
    const header = pass ? `TG-REVIEW ${digest} PASS 0/0/0` : `TG-REVIEW ${digest} FAIL 0/1/0`;
    receipt(name, 'post_message', { text: `${header}\n审查依据：已核验目标文件与边界调用。` }, 'Posted message.', model, name);
  };
  const verify = () => receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.');
  const step = (status, sliceId = 'S1') => advanceBlueprintStage({ ...opts(), sliceId, status });
  const advance = (status, sliceId = 'S1') => {
    const r = step(status, sliceId);
    assert.ok(r.ok, r.message);
    return r;
  };
  const userSay = (text) => {
    appendFileSync(join(rootLog, 'transcript_full.jsonl'), JSON.stringify({
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(++now).toISOString(),
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`
    }) + '\n');
  };
  const preflight = (sliceId = 'S1') => {
    const bp = current();
    const phase = bp.phases[0];
    const slice = phase.stages.build.waves[0].slices.find(s => s.id === sliceId);
    return checkSliceDelivery(bp, phase, slice, 'preflight', opts());
  };

  return { dir, blueprintPath: init.blueprintPath, workspaceRoot, appDataDir, dataDir, opts, current, put, write, receipt, review, verify, step, advance, preflight, userSay };
}

test('1) Windows CRLF 变更锚点：忽略行尾 CR 避免大文件全量翻红，纯行尾变化不误标为新文件', t => {
  const bigLf = Array.from({ length: 120 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n') + '\n';
  const pureCrlf = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
  const f = createFixture(t, {
    preCommittedFiles: {
      'src/big.js': bigLf,
      'src/eol-only.js': pureCrlf
    }
  });

  // 把已提交的 LF 文件在工作区改写为 CRLF，且 big.js 仅改 1 行，eol-only.js 仅换行尾不改内容
  const bigEditedCrlf = bigLf.replace('const line50 = 50;', 'const line50 = 999;').replace(/\n/g, '\r\n');
  f.put('src/big.js', bigEditedCrlf);
  f.put('src/eol-only.js', pureCrlf.replace(/\n/g, '\r\n'));
  f.put('src/brand-new.js', 'export const fresh = 1;\nexport const two = 2;\n');
  // 已暂存 0 字节新文件在 git diff --unified=0 下仅含 new file mode 无 --- /dev/null，必须识别为新文件而非仅行尾变化
  f.put('src/empty-staged.txt', '');
  execFileSync('git', ['-C', f.workspaceRoot, 'add', 'src/empty-staged.txt'], { stdio: 'ignore' });

  const anchors = captureReviewDiffAnchors(f.workspaceRoot, ['src/big.js', 'src/eol-only.js', 'src/brand-new.js', 'src/empty-staged.txt']);
  assert.equal(anchors['src/big.js'].added, 1, 'CRLF 环境下 1 行实改不得膨胀为 120 行全文件翻红');
  assert.equal(anchors['src/big.js'].removed, 1);
  assert.deepEqual(anchors['src/big.js'].hunks, ['L50']);
  assert.equal(anchors['src/big.js'].isNewFile, false);

  assert.equal(anchors['src/eol-only.js'].added, 0, '纯 CRLF 行尾变化不得误标为新文件全量新增');
  assert.equal(anchors['src/eol-only.js'].removed, 0);
  assert.equal(anchors['src/eol-only.js'].isNewFile, false);
  assert.deepEqual(anchors['src/eol-only.js'].hunks, ['仅行尾/模式变化']);

  assert.equal(anchors['src/brand-new.js'].isNewFile, true);
  assert.equal(anchors['src/brand-new.js'].added, 2);
  assert.equal(anchors['src/empty-staged.txt'].isNewFile, true, '已暂存 0 字节新文件必须标为新文件');
  assert.deepEqual(anchors['src/empty-staged.txt'].hunks, []);
});

test('2) gitignored 只读输入（如 .tiangong/design-system.md）纳入 review.context 且不漂移 scopedDigest，缺文件仍 Fail-Closed', t => {
  const f = createFixture(t, {
    strategy: 'single',
    tier: 'L2',
    inputs: ['.tiangong/design-system.md', 'api.txt'],
    gitignore: '.tiangong/\n'
  });
  f.put('.tiangong/design-system.md', '# Design System v1\n--dt-bg: #fff;\n');
  f.write('eng', 'src/app.js', 'export const v = 1;\n', roles.l2Worker);

  const snapWithIgnored = captureScopedBlueprintSnapshot(f.workspaceRoot, {
    scopes: ['src/**'],
    inputs: ['.tiangong/design-system.md', 'api.txt'],
    match: matchPathToScopes
  });
  assert.equal(snapWithIgnored.ok, true);
  assert.equal(snapWithIgnored.review.complete, true, '存在的 gitignored 只读输入必须让 review.complete 为 true');
  assert.ok(snapWithIgnored.review.dependencies.includes('.tiangong/design-system.md'));

  // 变更 .tiangong/design-system.md 内容后：scopedDigest 不漂移（兼容历史已验收切片），但 review.context 必须变化从而正确失效增量复用
  f.put('.tiangong/design-system.md', '# Design System v2\n--dt-bg: #000;\n');
  const snapAfterEdit = captureScopedBlueprintSnapshot(f.workspaceRoot, {
    scopes: ['src/**'],
    inputs: ['.tiangong/design-system.md', 'api.txt'],
    match: matchPathToScopes
  });
  assert.equal(snapAfterEdit.scopedDigest, snapWithIgnored.scopedDigest, 'gitignored 只读输入改动不得漂移历史已验收切片的 scopedDigest');
  assert.notEqual(snapAfterEdit.review.context, snapWithIgnored.review.context, '只读设计规范改动必须刷新 review.context');

  // 反向 Fail-Closed：声明不存在的只读输入路径仍须保持 complete = false
  const snapMissing = captureScopedBlueprintSnapshot(f.workspaceRoot, {
    scopes: ['src/**'],
    inputs: ['.tiangong/does-not-exist.md', 'api.txt'],
    match: matchPathToScopes
  });
  assert.equal(snapMissing.review.complete, false, '不存在的输入路径必须保持 Fail-Closed');

  // 边界防崩溃：inputs 包含字面目录（如 "docs/specs"）不得触发 assertManagedFile 抛错导致快照失败；RUNTIME 大小写变体绝不纳入 dependencies
  f.put('docs/specs/readme.md', '# Spec\n');
  execFileSync('git', ['-C', f.workspaceRoot, 'add', 'docs/specs/readme.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', f.workspaceRoot, 'commit', '-m', 'add spec dir'], { stdio: 'ignore' });
  const snapWithDir = captureScopedBlueprintSnapshot(f.workspaceRoot, {
    scopes: ['src/**'],
    inputs: ['docs/specs', 'api.txt', '.TIANGONG/swarm-blueprint.json'],
    match: matchPathToScopes
  });
  assert.equal(snapWithDir.ok, true, '字面目录 inputs 不得令局部快照崩溃');
  assert.equal(snapWithDir.review.dependencies.some(d => /swarm-blueprint\.json$/i.test(d)), false, 'RUNTIME 过程文件大小写变体绝不得纳入依赖');

  // 防覆写回填漏洞：已存在非空 checkpointReviewContext 时，输入文件改版后 refreshSliceReviewContextBeforeRepair 绝不得覆写旧上下文
  f.advance('in_review');
  const sKey = sliceEvidenceKey(f.current(), f.current().phases[0].stages.build.waves[0].slices[0]);
  const storedBeforeEdit = getStateKey(sKey, f.opts());
  assert.ok(storedBeforeEdit.checkpointReviewContext, '新建检查点应已写入非空 checkpointReviewContext');
  f.put('.tiangong/design-system.md', '# Design System v3\n--dt-bg: #123;\n');
  const didOverwrite = refreshSliceReviewContextBeforeRepair(f.current(), f.current().phases[0], f.current().phases[0].stages.build.waves[0].slices[0], f.opts());
  assert.equal(didOverwrite, false, '已存在非空 checkpointReviewContext 时严禁覆写，防止 V1 审查冒充 V2 上下文');
  assert.equal(getStateKey(sKey, f.opts()).checkpointReviewContext, storedBeforeEdit.checkpointReviewContext);
});

test('3) 只读 git diff 豁免非只读工具误判且绝不替代现存文件 read_file；危险参数与未读回严格拦截；非写缺口不连坐清零', t => {
  const f = createFixture(t, {
    strategy: 'single',
    tier: 'L1',
    preCommittedFiles: { 'src/a.js': 'const a = 1;\n', 'src/b.js': 'const b = 1;\n' }
  });
  f.write('eng', 'src/a.js', 'const a = 2;\n');
  f.write('eng', 'src/b.js', 'const b = 2;\n');
  f.advance('in_review');
  f.verify();

  // 反向 1（防作弊）：只跑未截断的 git diff 而不 read_file 现存修改文件，绝不能当成已读回全文放行
  f.review('rev-diff-only', ['src/a.js', 'src/b.js'], {
    skipRead: true,
    extraToolCalls: [{
      tool: 'run_command',
      args: { CommandLine: 'git diff --no-ext-diff --no-textconv --no-renames HEAD -- src/a.js src/b.js' },
      content: 'Command exited with code 0.\n\nCommand output:\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n--- a/src/b.js\n+++ b/src/b.js\n@@ -1 +1 @@\n-const b = 1;\n+const b = 2;\n'
    }]
  });
  assert.equal(f.step('accepted').ok, false, '只读 git diff 绝不可替代现存修改文件的 read_file 全文读回');

  // 反向 2（防外部驱动/注入绕过）：缺 --no-ext-diff / --no-textconv 或携带 -c 的 git diff 必须按非只读工具拦截
  f.review('rev-no-flags-diff', ['src/a.js', 'src/b.js'], {
    extraToolCalls: [{
      tool: 'run_command',
      args: { CommandLine: 'git diff HEAD -- src/a.js' },
      content: 'Command exited with code 0.\n\nCommand output:\nok'
    }]
  });
  const noFlagsPre = f.preflight();
  assert.equal(noFlagsPre.ok, false, '缺少 --no-ext-diff --no-textconv 的裸 git diff 不得豁免');
  assert.match(noFlagsPre.issues.join('\n'), /使用了非只读或未核实工具 run_command/);

  f.review('rev-evil-diff', ['src/a.js', 'src/b.js'], {
    extraToolCalls: [{
      tool: 'run_command',
      args: { CommandLine: 'git diff --no-ext-diff --no-textconv -c core.pager=evil HEAD -- src/a.js' },
      content: 'Command exited with code 0.\n\nCommand output:\nok'
    }]
  });
  const evilPre = f.preflight();
  assert.equal(evilPre.ok, false);
  assert.match(evilPre.issues.join('\n'), /使用了非只读或未核实工具 run_command/);

  // 反向 3（防非目标文件越界查 diff）：对非本片目标文件跑 git diff 不得走现存目标文件豁免
  f.review('rev-other-target', ['src/a.js', 'src/b.js'], {
    extraToolCalls: [{
      tool: 'run_command',
      args: { CommandLine: 'git diff --no-ext-diff --no-textconv --no-renames HEAD -- api.txt' },
      content: 'The tool\'s output was truncated due to being too long. You can find the full output in a file at file:///tmp/fake.txt.\n\nHere is a preview:\nCommand exited with code 0.',
      opts: { truncated: true }
    }]
  });
  assert.equal(f.preflight().ok, false, '非本片目标文件截断 git diff 不得被静默豁免');

  // 正向：完整 read_file 全文 + 截断/完整合法只读 git diff（必含 --no-ext-diff --no-textconv 且目标均属本片现存文件）必须正常放行且不报「不是本次删除项」
  const savedOut = join(f.dir, 'truncated-diff.txt');
  writeFileSync(savedOut, 'Command exited with code 0.\n\nCommand output:\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n');
  f.review('rev-good-with-diff', ['src/a.js', 'src/b.js'], {
    extraToolCalls: [
      {
        tool: 'run_command',
        args: { CommandLine: `git -C "${f.workspaceRoot.replace(/\\/g, '/')}" diff --no-ext-diff --no-textconv --no-renames HEAD -- src/a.js` },
        content: `The tool's output was truncated due to being too long. You can find the full output in a file at file:///${savedOut.replace(/\\/g, '/')}.\n\nHere is a preview:\nCommand exited with code 0.\n--- a/src/a.js`,
        opts: { truncated: true }
      },
      {
        tool: 'run_command',
        args: { CommandLine: 'git diff --no-ext-diff --no-textconv --unified=0 --ignore-cr-at-eol HEAD -- src/b.js' },
        content: 'Command exited with code 0.\n\nCommand output:\n@@ -1 +1 @@\n-const b = 1;\n+const b = 2;'
      }
    ]
  });
  const okPre = f.preflight();
  assert.equal(okPre.ok, true, '合法只读 git diff + 全文 read_file 必须通过预检：' + (okPre.issues || []).join('; '));
  assert.doesNotMatch((okPre.issues || []).join('\n'), /不是本次删除项/);
  f.advance('accepted');
});

test('4) 多分片大切片 in_review_ledger 分片并集复用（正交 L1 仅重审受损分片）+ 动态 review.note 不废已验收上下文', t => {
  const f = createFixture(t, {
    strategy: 'orthogonal',
    finalAuditScope: 'phase_only',
    tier: 'L1',
    inputs: ['.tiangong/design-system.md', 'api.txt'],
    gitignore: '.tiangong/\n'
  });
  f.put('.tiangong/design-system.md', '# Design Spec\n');

  // 制造 20 个文件（>18，自动拆成 2 个分片）
  const shardA = Array.from({ length: 10 }, (_, i) => `src/alpha/fileA${String(i).padStart(2, '0')}.js`);
  const shardB = Array.from({ length: 10 }, (_, i) => `src/beta/fileB${String(i).padStart(2, '0')}.js`);
  for (const rel of [...shardA, ...shardB]) {
    f.write('eng', rel, `export const id = "${rel}";\n`);
  }
  f.advance('in_review');

  // 第 1 轮：rev-a1（核心模型）覆盖全部 shardA 并 PASS（还带合法只读 git diff）；rev-b-fail 对 shardB 报 FAIL
  const pre0 = f.preflight();
  assert.equal(pre0.review.sharded, true, '20 个文件切片必须自动触发分片');
  const s1Files = pre0.review.shards[0].files;
  const s2Files = pre0.review.shards[1].files;

  // 反向：若某分片仅由轻量模型审过，L1 不得收割进分片复用
  f.review('rev-s1-light', s1Files, { pass: true, model: roles.lightReviewer });
  f.review('rev-s1-core', s1Files, {
    pass: true,
    model: roles.codeReviewer,
    extraToolCalls: [{
      tool: 'run_command',
      args: { CommandLine: `git -C "${f.workspaceRoot.replace(/\\/g, '/')}" diff --no-ext-diff --no-textconv --stat HEAD -- ${s1Files[0]}` },
      content: 'Command exited with code 0.\n\nCommand output:\n 1 file changed'
    }]
  });
  // 同轮并行的另一审查员仅漏读（无非只读工具违规），不得连坐抹掉 rev-s1-core 的合规 PASS
  f.review('rev-incomplete-peer', [], { pass: true, model: roles.codeReviewer, skipRead: true });
  f.review('rev-s2-fail', s2Files, { pass: false, model: roles.codeReviewer });

  // 修复 shard-2 中的 1 个文件并重新交回
  const g1 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-s2', reason: '修复分片 2 缺陷', model: roles.l1Core });
  assert.ok(g1.ok, g1.message);
  f.write('fix-s2', s2Files[0], 'export const fixed = true;\n', roles.l1Core);
  f.advance('in_review');

  const inc = readIncrementalReview(f.current(), f.opts());
  assert.equal(inc.items[0].mode, 'incremental', '多分片 L1 切片应自动复用已过的 shard-1 分片');
  assert.equal(inc.items[0].reuseKind, 'in_review_ledger');
  assert.equal(inc.items[0].shardedUnion, true);
  assert.deepEqual(inc.items[0].reusable.sort(), [...s1Files].sort());
  assert.deepEqual(inc.items[0].required.sort(), [...s2Files].sort());

  // 反向：同一审查员 rev-s1-core 试图包揽两片（总独立审查人数仍仅 1 < 2）与轻量模型单独覆盖均严禁放行
  f.review('rev-s1-core', s2Files, { pass: true, model: roles.codeReviewer });
  f.review('rev-s2-light-only', s2Files, { pass: true, model: roles.lightReviewer });
  f.verify();
  assert.equal(f.step('accepted').ok, false, '旧复用审查员重复复审或 L1 缺全新核心模型时严禁放行');

  // 正向：派 1 名全新核心审查员覆盖剩余分片 s2Files（与复用分片 rev-s1-core 合计 2 名独立核心审查员 >= 2），必须直接通过验收！
  f.review('rev-s2-core', s2Files, { pass: true, model: roles.codeReviewer });
  const accepted = f.step('accepted');
  assert.ok(accepted.ok, '分片并集增量复核（1 名复用核心 + 1 名新派核心）必须顺利通过验收：' + accepted.message);

  // 验证阶段终审更新动态 review.note 后，in_review_ledger 分片增量上下文不被意外作废
  const revStart = advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '冻结阶段终审快照' });
  assert.ok(revStart.ok, revStart.message);
  assert.equal(verifyStoredDelivery(f.current(), { ...f.opts(), sliceIds: new Set(['S1']) }).ok, true);
  const g2 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-post-review', reason: '终审打回单文件修复', model: roles.l1Core });
  assert.ok(g2.ok, g2.message);
  assert.equal(g2.repairStage, 'phase_review');
  assert.equal(g2.phaseReviewBonus, DEFAULT_PHASE_REVIEW_EXTRA_REPAIR_ROUNDS);
  f.write('fix-post-review', s2Files[0], 'export const fixed = 2;\n', roles.l1Core);
  f.advance('in_review');
  const incAfterNote = readIncrementalReview(f.current(), f.opts());
  assert.equal(incAfterNote.items[0].mode, 'incremental', '更新阶段 review.note 后分片增量上下文不得失效');
  assert.deepEqual(incAfterNote.items[0].reusable.sort(), [...s1Files].sort());
  assert.deepEqual(incAfterNote.items[0].required.sort(), [...s2Files].sort());

  // 单独验证 accepted_baseline 路径在更新动态 phase.stages.review.note 后依然完整保留增量复用
  const fAcc = createFixture(t, { strategy: 'single', finalAuditScope: 'phase_only', tier: 'L2' });
  fAcc.write('eng', 'src/one.js', 'export const one = 1;\n', roles.l2Worker);
  fAcc.write('eng', 'src/two.js', 'export const two = 2;\n', roles.l2Worker);
  fAcc.advance('in_review');
  fAcc.review('rev-acc-1', ['src/one.js', 'src/two.js'], { pass: true, model: roles.codeReviewer });
  fAcc.verify();
  fAcc.advance('accepted');
  const enterRevAcc = advanceBlueprintStage({ ...fAcc.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '更新动态阶段终审备注' });
  assert.ok(enterRevAcc.ok, enterRevAcc.message);
  const gAcc = grantSliceRepair({ ...fAcc.opts(), sliceId: 'S1', memberName: 'fix-acc', reason: '单文件终审打回', model: roles.l2Worker });
  assert.ok(gAcc.ok, gAcc.message);
  fAcc.write('fix-acc', 'src/one.js', 'export const one = 2;\n', roles.l2Worker);
  fAcc.advance('in_review');
  const incAcc = readIncrementalReview(fAcc.current(), fAcc.opts());
  assert.equal(incAcc.items[0].mode, 'incremental', 'accepted_baseline 在阶段 review.note 变动后必须保持增量复用');
  assert.equal(incAcc.items[0].reuseKind, 'accepted_baseline');
  assert.deepEqual(incAcc.items[0].required, ['src/one.js']);
  assert.deepEqual(incAcc.items[0].reusable, ['src/two.js']);
});

test('5) 切片返修与阶段终审返修分账：切片期严守 5/5，进阶段终审自动加 +3 轮至 8/8，达 8/8 仍严格硬熔断', t => {
  const f = createFixture(t, { strategy: 'single', tier: 'L2' });
  f.write('eng', 'src/mod.js', 'export const v = 0;\n', roles.l2Worker);
  f.advance('in_review');

  // 切片期内连修 5 轮均通过，第 6 轮在未进入阶段终审时必须撞 5/5 硬熔断
  for (let i = 1; i <= 5; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: `fix-r${i}`,
      reason: `切片内第 ${i} 轮修复`,
      ...(i >= 4 ? { designReviewed: `第 ${i} 轮回设计层冻结不变量并收敛状态机` } : {}),
      model: roles.l2Worker
    });
    assert.ok(g.ok, g.message);
    assert.equal(g.repairStage, 'slice');
    f.write(`fix-r${i}`, 'src/mod.js', `export const v = ${i};\n`, roles.l2Worker);
    f.advance('in_review');
  }
  const blockedAt5 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-r6-blocked',
    reason: '切片期内第 6 轮应被硬熔断拦截',
    designReviewed: '即使带设计收敛说明也不得绕过切片 5 轮硬上限',
    model: roles.l2Worker
  });
  assert.equal(blockedAt5.ok, false);
  assert.equal(blockedAt5.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedAt5.reviewLimit, 5);

  // 反向防篡改：手工编辑蓝图 JSON 将 phase.stages.review.status 改为 in_progress 并伪造 attempts[].repairStage，
  // 因私密 dataDir 缺少真实阶段终审检查点与审计记录，必须仍被 5/5 硬熔断拦截！
  const rawBpBackup = readFileSync(f.blueprintPath, 'utf8');
  const tamperedBp = JSON.parse(rawBpBackup);
  tamperedBp.phases[0].stages.review.status = 'in_progress';
  tamperedBp.runtime.attempts.at(-1).repairStage = 'phase_review';
  writeFileSync(f.blueprintPath, JSON.stringify(tamperedBp, null, 2));
  const blockedTamper = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-r6-tamper',
    reason: '手改 JSON 企图骗取阶段终审额外轮次',
    designReviewed: '即使手改 JSON 也绝不可绕过私密 dataDir 核验',
    model: roles.l2Worker
  });
  assert.equal(blockedTamper.ok, false, '手改蓝图 JSON 伪造 review.status 或 repairStage 必须被拦截');
  assert.equal(blockedTamper.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedTamper.reviewLimit, 5);
  writeFileSync(f.blueprintPath, rawBpBackup);

  // 切片验收通过后进入阶段级终审（phase.stages.review.status = in_progress）
  f.review('rev-ok', ['src/mod.js'], { pass: true, model: roles.codeReviewer });
  f.verify();
  f.advance('accepted');
  const enterPhaseReview = advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '进入阶段终审' });
  assert.ok(enterPhaseReview.ok, enterPhaseReview.message);

  // 阶段终审打回享有 +3 轮独立余量（第 6、7、8 轮可合规授修），且 repairStage 经 sanitizeRuntime 持久落盘
  for (let i = 6; i <= 8; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: `fix-pr${i}`,
      reason: `阶段终审第 ${i} 轮收敛修复`,
      designReviewed: `阶段终审第 ${i} 轮冻结跨片边界不变量说明`,
      model: roles.l2Worker
    });
    assert.ok(g.ok, `阶段终审第 ${i} 轮应获独立余量放行：` + g.message);
    assert.equal(g.repairStage, 'phase_review');
    assert.equal(g.phaseReviewBonus, 3);
    assert.equal(f.current().runtime.attempts.at(-1).repairStage, 'phase_review', 'attempts[].repairStage 必须经 sanitizeRuntime 持久化保留');
    f.write(`fix-pr${i}`, 'src/mod.js', `export const v = ${i};\n`, roles.l2Worker);
    f.advance('in_review');
  }

  // engineeringReport 与 grantSliceRepair 口径一致：即使 review.status 后续离开 in_progress，因持久化了 repairStage 仍保持 8/8 一致
  const bpNow = f.current();
  const bpAfterStatusLeave = structuredClone(bpNow);
  bpAfterStatusLeave.phases[0].stages.review.status = 'pending';
  const report = engineeringReport(bpAfterStatusLeave, evaluateBlueprintSchedule(bpAfterStatusLeave, { checkWriteScopesConflict }));
  assert.ok(report.lines.some(l => l.includes('返修硬熔断拦截') && l.includes('S1(审改8/8·含终审+3)')), report.lines.join('\n'));
  const blockedAt8 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-pr9-blocked',
    reason: '阶段终审第 9 轮必须再次触发硬熔断',
    designReviewed: '超 8 轮硬上限仍须用户显式拍板',
    model: roles.l2Worker
  });
  assert.equal(blockedAt8.ok, false);
  assert.equal(blockedAt8.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedAt8.reviewLimit, 8);
  assert.equal(blockedAt8.phaseReviewRepairs, DEFAULT_PHASE_REVIEW_HARD_REPAIR_ROUNDS);
  assert.equal(blockedAt8.phaseReviewLimit, DEFAULT_PHASE_REVIEW_HARD_REPAIR_ROUNDS);
});

test('7) 二维独立硬熔断：0 切片返修进阶段终审严守 3/3（禁烧至 8 轮与 build 绕过）、用户批准续修可解锁且切片期续修不顺延赠送给终审', t => {
  // 7A: 切片期 0 返修直接验收通过 -> 进入阶段终审 -> 最多只能独立返修 3 轮，第 4 轮（总 3/8）即刻硬停
  const f = createFixture(t, { strategy: 'single', tier: 'L2' });
  f.write('eng', 'src/zero.js', 'export const v = 0;\n', roles.l2Worker);
  f.advance('in_review');
  f.review('rev-init', ['src/zero.js'], { pass: true, model: roles.codeReviewer });
  f.verify();
  f.advance('accepted');
  const enterPr = advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '0返修切片进入阶段终审' });
  assert.ok(enterPr.ok, enterPr.message);

  for (let i = 1; i <= 3; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: `fix-zero-pr${i}`,
      reason: `阶段终审第 ${i} 轮收敛`,
      model: roles.l2Worker
    });
    assert.ok(g.ok, g.message);
    assert.equal(g.repairStage, 'phase_review');
    assert.equal(g.phaseReviewLimit, 3);
    f.write(`fix-zero-pr${i}`, 'src/zero.js', `export const v = ${i};\n`, roles.l2Worker);
    f.advance('in_review');
  }

  // 第 4 轮阶段终审返修：尽管总审改仅 3/8，但阶段终审独立计数已达 3/3，必须立即硬停
  const blockedAtPr3 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-zero-pr4-blocked',
    reason: '阶段终审第 4 轮应撞 3/3 独立硬熔断',
    designReviewed: '即使回设计层冻结不变量也不得突破阶段终审 3 轮硬停',
    model: roles.l2Worker
  });
  assert.equal(blockedAtPr3.ok, false, '0 切片返修切片在阶段终审第 4 轮必须撞 3/3 硬熔断，严禁白烧至 8 轮');
  assert.equal(blockedAtPr3.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedAtPr3.reviewRepairs, 3);
  assert.equal(blockedAtPr3.reviewLimit, 8);
  assert.equal(blockedAtPr3.phaseReviewRepairs, 3);
  assert.equal(blockedAtPr3.phaseReviewLimit, 3);
  assert.match(blockedAtPr3.message, /阶段终审独立返修 3\/3 轮/);

  // 即使存在真实编译失败回执并改传 --repair-kind build，也严禁绕过阶段终审 3/3 硬停
  f.receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 1.\n\nError: tsc failed');
  const blockedBuild = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-zero-pr4-build',
    reason: '尝试借 build 绕过终审独立硬停',
    repairKind: 'build',
    designReviewed: '携带真实编译失败与设计说明仍不可绕过硬停',
    model: roles.l2Worker
  });
  assert.equal(blockedBuild.ok, false, '阶段终审 3/3 硬停后 build 类型也不得绕过用户拍板');
  assert.equal(blockedBuild.code, 'REPAIR_HARD_STOP');

  // engineeringReport 展示口径与硬熔断一致
  const bpHard = f.current();
  const reportHard = engineeringReport(bpHard, evaluateBlueprintSchedule(bpHard, { checkWriteScopesConflict }));
  assert.ok(reportHard.lines.some(l => l.includes('返修硬熔断拦截') && l.includes('S1(终审返修3/3·总3/8)')), reportHard.lines.join('\n'));

  // 7B: 根会话用户输入批准续修口令 -> 追加 2 轮（终审上限 3->5，总上限 8->10），第 6 轮再次硬停且新签名防重放
  f.userSay(`批准续修 S1 2 ${blockedAtPr3.signature}`);
  for (let i = 4; i <= 5; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: `fix-zero-pr${i}`,
      reason: `用户批准后终审第 ${i} 轮`,
      designReviewed: `第 ${i} 轮按用户批准续修收敛终审边界`,
      model: roles.l2Worker
    });
    assert.ok(g.ok, `用户批准续修后第 ${i} 轮应放行：` + g.message);
    assert.equal(g.phaseReviewLimit, 5);
    f.write(`fix-zero-pr${i}`, 'src/zero.js', `export const v = ${i};\n`, roles.l2Worker);
    f.advance('in_review');
  }
  const blockedAtPr5 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-zero-pr6-blocked',
    reason: '续修 2 轮用尽后第 6 轮必须再次硬停',
    designReviewed: '续修用尽须重新请用户拍板',
    model: roles.l2Worker
  });
  assert.equal(blockedAtPr5.ok, false);
  assert.equal(blockedAtPr5.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedAtPr5.phaseReviewRepairs, 5);
  assert.equal(blockedAtPr5.phaseReviewLimit, 5);
  assert.equal(blockedAtPr5.reviewRepairs, 5);
  assert.equal(blockedAtPr5.reviewLimit, 10);
  assert.notEqual(blockedAtPr5.signature, blockedAtPr3.signature, '新硬停必须生成全新签名防止旧口令重放');

  // 7C: 切片期用户批准的 extraBudget 不得顺延赠送给阶段终审独立上限
  const fSlice = createFixture(t, { strategy: 'single', tier: 'L2' });
  fSlice.write('eng', 'src/se.js', 'export const s = 0;\n', roles.l2Worker);
  fSlice.advance('in_review');
  for (let i = 1; i <= 5; i += 1) {
    const g = grantSliceRepair({
      ...fSlice.opts(),
      sliceId: 'S1',
      memberName: `fix-sl-${i}`,
      reason: `切片第 ${i} 轮`,
      ...(i >= 4 ? { designReviewed: `切片第 ${i} 轮冻结设计不变量` } : {}),
      model: roles.l2Worker
    });
    assert.ok(g.ok, g.message);
    fSlice.write(`fix-sl-${i}`, 'src/se.js', `export const s = ${i};\n`, roles.l2Worker);
    fSlice.advance('in_review');
  }
  const sliceStop = grantSliceRepair({
    ...fSlice.opts(),
    sliceId: 'S1',
    memberName: 'fix-sl-6',
    reason: '切片第 6 轮触发硬停',
    designReviewed: '申请用户批准切片期续修',
    model: roles.l2Worker
  });
  assert.equal(sliceStop.ok, false);
  assert.equal(sliceStop.code, 'REPAIR_HARD_STOP');
  fSlice.userSay(`批准续修 S1 2 ${sliceStop.signature}`);
  // 切片期仅消耗第 6 轮（剩 1 轮切片续修未用）即验收通过并进入阶段终审
  const gSl6 = grantSliceRepair({
    ...fSlice.opts(),
    sliceId: 'S1',
    memberName: 'fix-sl-6',
    reason: '切片第 6 轮续修收口',
    designReviewed: '按用户批准收口切片期缺陷',
    model: roles.l2Worker
  });
  assert.ok(gSl6.ok, gSl6.message);
  fSlice.write('fix-sl-6', 'src/se.js', 'export const s = 6;\n', roles.l2Worker);
  fSlice.advance('in_review');
  fSlice.review('rev-sl-ok', ['src/se.js'], { pass: true, model: roles.codeReviewer });
  fSlice.verify();
  fSlice.advance('accepted');
  assert.ok(advanceBlueprintStage({ ...fSlice.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '进入阶段终审' }).ok);

  // 阶段终审只享独立 3 轮（第 7、8、9 轮），切片期批的 +2 不顺延给阶段终审；第 10 轮（总 9/10）必须撞终审 3/3 硬停！
  for (let i = 7; i <= 9; i += 1) {
    const g = grantSliceRepair({
      ...fSlice.opts(),
      sliceId: 'S1',
      memberName: `fix-sl-pr${i}`,
      reason: `终审第 ${i - 6} 轮`,
      designReviewed: `终审第 ${i - 6} 轮冻结跨片契约不变量`,
      model: roles.l2Worker
    });
    assert.ok(g.ok, g.message);
    assert.equal(g.phaseReviewLimit, 3, '切片期批准的 +2 绝不得叠加到阶段终审独立上限');
    fSlice.write(`fix-sl-pr${i}`, 'src/se.js', `export const s = ${i};\n`, roles.l2Worker);
    fSlice.advance('in_review');
  }
  const blockedSlPr4 = grantSliceRepair({
    ...fSlice.opts(),
    sliceId: 'S1',
    memberName: 'fix-sl-pr10',
    reason: '终审第 4 轮应被终审 3/3 独立硬停拦截',
    designReviewed: '即使总预算还有 9/10 也不可突破终审 3/3',
    model: roles.l2Worker
  });
  assert.equal(blockedSlPr4.ok, false);
  assert.equal(blockedSlPr4.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedSlPr4.reviewRepairs, 9);
  assert.equal(blockedSlPr4.reviewLimit, 10);
  assert.equal(blockedSlPr4.phaseReviewRepairs, 3);
  assert.equal(blockedSlPr4.phaseReviewLimit, 3);
});

test('8) 旧版无 repairStage 历史账本按 firstCheckpointAt 精准归类（重拍阶段检查点不漂移、抗工作区 JSON 篡改）', t => {
  const f = createFixture(t, { strategy: 'single', tier: 'L2' });
  f.write('eng', 'src/legacy.js', 'export const n = 0;\n', roles.l2Worker);
  f.advance('in_review');

  // 切片期 4 轮返修（类似 FDE P3-S4 历史结构）
  for (let i = 1; i <= 4; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: `fix-leg-${i}`,
      reason: `历史切片第 ${i} 轮`,
      ...(i >= 4 ? { designReviewed: '历史切片第 4 轮收敛不变量' } : {}),
      model: roles.l2Worker
    });
    assert.ok(g.ok, g.message);
    f.write(`fix-leg-${i}`, 'src/legacy.js', `export const n = ${i};\n`, roles.l2Worker);
    f.advance('in_review');
  }
  f.review('rev-leg-init', ['src/legacy.js'], { pass: true, model: roles.codeReviewer });
  f.verify();
  f.advance('accepted');
  assert.ok(advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '首次进阶段终审' }).ok);

  // 终审后做第 5 轮返修，然后模拟 v1.10.0 旧版账本：剥离工作区与私密账本中的 repairStage 字段
  const g5 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-leg-5',
    reason: '旧版终审第 1 轮返修',
    designReviewed: '旧版终审第 1 轮收敛不变量',
    model: roles.l2Worker
  });
  assert.ok(g5.ok, g5.message);
  f.write('fix-leg-5', 'src/legacy.js', 'export const n = 5;\n', roles.l2Worker);
  f.advance('in_review');

  const bpBeforeStrip = f.current();
  const auditKey = `blueprintRepairAudit::${bpBeforeStrip.id}::S1`;
  const rawAudit = getStateKey(auditKey, { dataDir: f.dataDir });
  markStateKey(auditKey, {
    entries: rawAudit.entries.map(({ attemptId, repairKind, at }) => ({ attemptId, repairKind, at }))
  }, { dataDir: f.dataDir });
  // 同时模拟恶意篡改工作区 JSON 的伪造预算/收敛模式（保留正常旧版 requestedAt 以同步校验只读 engineeringReport 依托 firstAt 不漂移）
  const origLeg5ReqAt = bpBeforeStrip.runtime.attempts.find(a => a.memberName === 'fix-leg-5').requestedAt;
  const tampered = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  for (const att of tampered.runtime.attempts) {
    delete att.repairStage;
  }
  tampered.runtime.sliceEvidence.S1.extraRepairBudget = 99;
  tampered.runtime.sliceEvidence.S1.phaseReviewExtraRepairBudget = 99;
  tampered.runtime.sliceEvidence.S1.convergeMode = 'critical_only';
  writeFileSync(f.blueprintPath, JSON.stringify(tampered, null, 2));

  // 验收第 5 轮并重新进入阶段终审（刷新 phase.checkpoint.at 为更大时间戳 T2，验证 firstCheckpointAt / checkpoint.firstAt 仍锚定在 T1！）
  f.review('rev-leg-5', ['src/legacy.js'], { pass: true, model: roles.codeReviewer });
  f.verify();
  f.advance('accepted');
  assert.ok(advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress', summary: '重拍阶段终审检查点' }).ok);

  // 此时旧版第 5 轮已占终审 1/3，应仅余第 6、7 轮（共 2 轮）
  for (let i = 6; i <= 7; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: `fix-leg-${i}`,
      reason: `终审第 ${i - 4} 轮`,
      designReviewed: `终审第 ${i - 4} 轮收敛跨片问题`,
      model: roles.l2Worker
    });
    assert.ok(g.ok, `历史 1/3 终审返修后第 ${i} 轮应放行：` + g.message);
    assert.equal(g.phaseReviewLimit, 3, '工作区伪造 phaseReviewExtraRepairBudget=99 必须被私密防篡改核验忽略');
    f.write(`fix-leg-${i}`, 'src/legacy.js', `export const n = ${i};\n`, roles.l2Worker);
    f.advance('in_review');
  }

  // 确认 phase.checkpoint.firstAt 同步保留在工作区、伪造的 sliceEvidence 预算与收敛模式已被清除且 engineeringReport 展示口径一致
  const bpLegNow = f.current();
  assert.ok(bpLegNow.phases[0].checkpoint.firstAt > 0 && bpLegNow.phases[0].checkpoint.firstAt < bpLegNow.phases[0].checkpoint.at, '重拍检查点后 firstAt 须保留首次终审时间');
  assert.equal(bpLegNow.runtime.sliceEvidence.S1.extraRepairBudget, undefined, '合规授修写回时必须清除被手改的伪造 extraRepairBudget');
  assert.equal(bpLegNow.runtime.sliceEvidence.S1.phaseReviewExtraRepairBudget, undefined, '合规授修写回时必须清除被手改的伪造 phaseReviewExtraRepairBudget');
  assert.equal(bpLegNow.runtime.sliceEvidence.S1.convergeMode, undefined, '合规授修写回时必须清除被手改的伪造 convergeMode');
  const legReport = engineeringReport(bpLegNow, evaluateBlueprintSchedule(bpLegNow, { checkWriteScopesConflict }));
  assert.ok(legReport.lines.some(l => l.includes('返修硬熔断拦截') && l.includes('S1(终审返修3/3·总7/8)')), legReport.lines.join('\n'));
  const directLimits = resolveSliceRepairLimits(bpLegNow.phases[0], bpLegNow.phases[0].stages.build.waves[0].slices[0], [], {
    extraBudget: 2,
    verifiedPhaseReview: true
  });
  assert.equal(directLimits.effectivePhaseReviewLimit, 3, '未传 phaseReviewExtraBudget 时默认 0，不得自动顺延切片期 extraBudget');

  // 进一步恶意篡改工作区 JSON 将旧版第 5 轮 requestedAt 改为 0，验证 grantSliceRepair 仍凭私密 dataDir 审计账本精准触发 3/3 硬停！
  assert.ok(origLeg5ReqAt > 0);
  const tamperedReqAt = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  const leg5Att = tamperedReqAt.runtime.attempts.find(a => a.memberName === 'fix-leg-5');
  leg5Att.requestedAt = 0;
  writeFileSync(f.blueprintPath, JSON.stringify(tamperedReqAt, null, 2));

  // 第 8 轮：总审改仅 7/8，但旧版第 5 轮 + 新版第 6/7 轮合计终审 3/3，必须精准拦截！
  const blockedLeg8 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-leg-8',
    reason: '终审累计达 3/3 必须拦截（含旧版第 5 轮）',
    designReviewed: '即使重拍检查点且篡改工作区 requestedAt 也不得漏算旧版第 5 轮',
    model: roles.l2Worker
  });
  assert.equal(blockedLeg8.ok, false, '重拍 checkpoint 与篡改工作区后旧版第 5 轮仍须计入终审 3/3 并触发硬停');
  assert.equal(blockedLeg8.code, 'REPAIR_HARD_STOP');
  assert.equal(blockedLeg8.reviewRepairs, 7);
  assert.equal(blockedLeg8.reviewLimit, 8);
  assert.equal(blockedLeg8.phaseReviewRepairs, 3);
  assert.equal(blockedLeg8.phaseReviewLimit, 3);
});

test('6) monitor 创建时注入蓝图暂停守卫 brief（含模型覆写合并与去重），非 monitor 与无蓝图不注入', t => {
  const f = createFixture(t, { strategy: 'single', tier: 'L2' });
  const settings = sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } });
  const ctx = { settings, dataDir: f.dataDir, appDataDir: f.appDataDir, now: Date.now() };

  // 正向：有活跃工程蓝图且 conversationId 匹配时，创建 monitor 自动在 brief 注入【天工看门狗暂停守卫】并保留模型锁定改写，指引读执行板前 30 行或蓝图前 200 行
  const res = handlePreToolUse({
    conversationId: 'root',
    workspaceRoot: f.workspaceRoot,
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'monitor', model: roles.l1Core, brief: '[readonly]\nWatch swarm stalls.' }
    }
  }, ctx);
  assert.equal(res.decision, 'allow');
  assert.equal(res.overwrite?.model, roles.monitor);
  assert.match(res.overwrite?.brief || '', /【天工看门狗暂停守卫】/);
  assert.match(res.overwrite?.brief || '', /execution-board\.md.*前 30 行|前 200 行/);
  assert.doesNotMatch(res.overwrite?.brief || '', /前 35 行/);

  // 反向跨会话隔离：同工作区无关新会话 B 创建 monitor 时，绝不被会话 root 遗留蓝图劫持注入暂停守卫
  const resOtherSession = handlePreToolUse({
    conversationId: 'unrelated-session-b',
    workspaceRoot: f.workspaceRoot,
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'monitor', model: roles.monitor, brief: '[readonly]\nWatch other swarm.' }
    }
  }, ctx);
  assert.equal(resOtherSession.overwrite?.brief, undefined, '同工作区他会话蓝图绝不得劫持无关新会话 monitor');

  // 幂等去重：已含守卫时不重复拼接
  const resDup = handlePreToolUse({
    conversationId: 'root',
    workspaceRoot: f.workspaceRoot,
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'monitor', model: roles.monitor, brief: res.overwrite.brief }
    }
  }, ctx);
  assert.equal(resDup.overwrite?.brief, undefined, '已含守卫时不重复改写 brief');

  // 反向：无工程蓝图的工作区创建 monitor 不注入蓝图守卫
  const emptyWs = mkdtempSync(join(tmpdir(), 'tg-no-bp-'));
  t.after(() => rmSync(emptyWs, { recursive: true, force: true }));
  const resNoBp = handlePreToolUse({
    conversationId: 'other-conv',
    workspaceRoot: emptyWs,
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'monitor', model: roles.monitor, brief: '[readonly]\nWatch.' }
    }
  }, ctx);
  assert.equal(resNoBp.overwrite?.brief, undefined, '非工程蓝图工作区不注入蓝图暂停守卫');
});
