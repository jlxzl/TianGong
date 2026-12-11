/**
 * 天工（TianGong）evolution-cli 单元测试（D3）
 * 覆盖：scan 只读输出与零建库、import-proposals 退出码 0/1/2、重复导入去重、BOM/非法 JSON/锁冲突、list 与 status
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  acquireExclusiveLock,
  getEvolutionDbPath,
  insertFrictionSignals,
  isExclusiveLockActive,
  listInboxProposals,
  listProjectMemories,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { workspaceHash as computeWorkspaceHash } from '../src/core/workspace-key.mjs';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'evolution-cli.mjs');

const tempDirs = [];

function makeTempDir(prefix = 'tg-evo-cli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function execCliCapture(argv, opts = {}) {
  let out = '';
  let err = '';
  const exitCode = await runEvolutionCli(argv, {
    ...opts,
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      err += chunk;
    }
  });
  return { exitCode, stdout: out, stderr: err, json: out.trim().startsWith('{') ? JSON.parse(out) : null };
}

test('evolution-cli scan: 未建库时严格只读零创建；有数据时准确聚合信号且不改写 DB', async () => {
  const dataDir = makeTempDir('tg-cli-scan-data-');
  const wsRoot = makeTempDir('tg-cli-scan-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T10:00:00Z');
  const dayMs = 24 * 3600 * 1000;

  // 1) 未建库时 scan 绝不可新建 evolution.db
  const emptyScan = await execCliCapture(
    ['scan', '--workspace', wsRoot, '--data-dir', dataDir, '--json'],
    { now }
  );
  assert.equal(emptyScan.exitCode, 0);
  assert.equal(existsSync(getEvolutionDbPath(dataDir)), false, 'scan 只读不得自动创建 evolution.db');
  assert.equal(emptyScan.json.workspaceHash, wsHash);
  assert.equal(emptyScan.json.sinceDays, 7);
  assert.equal(emptyScan.json.sessions, 0);
  assert.deepEqual(emptyScan.json.clusters, []);
  assert.equal(emptyScan.json.review, null);
  assert.equal(emptyScan.json.anchorsChecked, 0);
  assert.equal(emptyScan.json.staleAnchorCount, 0);
  assert.deepEqual(emptyScan.json.staleAnchors, []);

  // 2) 写入近期与超期信号 + 1 条失效代码锚点记忆，确认 scan 只读且不篡改状态
  insertFrictionSignals(
    [
      {
        uid: 'scan-1',
        ts: now - 1 * dayMs,
        workspaceHash: wsHash,
        conversationId: 'conv-a',
        signalType: 'cmd_fail',
        target: 'npm test',
        fingerprint: 'fp-err-1'
      },
      {
        uid: 'scan-2',
        ts: now - 2 * dayMs,
        workspaceHash: wsHash,
        conversationId: 'conv-b',
        signalType: 'cmd_fail',
        target: 'npm test',
        fingerprint: 'fp-err-1'
      },
      {
        uid: 'scan-old',
        ts: now - 20 * dayMs,
        workspaceHash: wsHash,
        conversationId: 'conv-old',
        signalType: 'cmd_fail',
        target: 'npm test',
        fingerprint: 'fp-old'
      }
    ],
    { dataDir, now }
  );

  upsertProjectMemory(
    {
      workspaceHash: wsHash,
      scope: 'project_private',
      category: 'arch',
      title: '测试只读扫描不改状态',
      guidance: 'g',
      codeAnchors: [{ file: 'src/nonexistent.mjs', line: 1, snippet: 'nope' }]
    },
    { dataDir, now }
  );

  const populatedScan = await execCliCapture(
    ['scan', '--workspace', wsRoot, '--since-days', '7', '--data-dir', dataDir, '--json'],
    { now }
  );
  assert.equal(populatedScan.exitCode, 0);
  assert.equal(populatedScan.json.sessions, 2);
  assert.equal(populatedScan.json.clusters.length, 1);
  assert.equal(populatedScan.json.clusters[0].key, 'cmd_fail:npm:fp:fp-err-1');
  assert.equal(populatedScan.json.clusters[0].count, 2);
  assert.equal(populatedScan.json.clusters[0].sessions, 2);
  assert.equal(populatedScan.json.totals.expiredSignals, 1);
  assert.match(populatedScan.json.review.command, /mark-reviewed --workspace ".+" --until-id \d+ --cutoff-ts \d+ --data-dir ".+" --json$/);
  assert.match(populatedScan.json.evidenceCommand, /evidence --workspace ".+" --since-days 7 --cluster "<聚类键>" --data-dir ".+" --json$/);
  assert.ok(
    populatedScan.stdout.split('\n').every((line) => Buffer.byteLength(line, 'utf8') < 8192),
    'scan 输出必须逐行可读，不产生超长单行'
  );
  assert.equal(populatedScan.json.anchorsChecked, 1);
  assert.equal(populatedScan.json.staleAnchorCount, 1);
  assert.equal(populatedScan.json.staleAnchors.length, 1);
  assert.equal(populatedScan.json.staleAnchors[0].title, '测试只读扫描不改状态');
  assert.match(populatedScan.json.staleAnchors[0].reasons[0], /missing_file:src\/nonexistent\.mjs/);
  assert.equal(
    listProjectMemories({ dataDir, workspaceHash: wsHash, status: 'active' }).length,
    1,
    'scan 只读模式不得把 active 记忆改为 stale'
  );

  // 3) evidence：未知聚类返回退出码 1 与可用键；已知聚类返回 0（无 transcript 时如实标注）
  const appDataDir = makeTempDir('tg-cli-scan-app-');
  const evMissing = await execCliCapture(
    ['evidence', '--workspace', wsRoot, '--cluster', 'cmd_fail:none', '--data-dir', dataDir, '--app-data-dir', appDataDir, '--json'],
    { now }
  );
  assert.equal(evMissing.exitCode, 1);
  assert.ok(evMissing.json.availableKeys.includes('cmd_fail:npm:fp:fp-err-1'));
  const evFound = await execCliCapture(
    ['evidence', '--workspace', wsRoot, '--cluster', 'cmd_fail:npm:fp:fp-err-1', '--limit', '1', '--data-dir', dataDir, '--app-data-dir', appDataDir, '--json'],
    { now }
  );
  assert.equal(evFound.exitCode, 0);
  assert.equal(evFound.json.items.length, 1);
  assert.equal(evFound.json.items[0].transcriptFound, false);

  // 4) mark-reviewed：缺参数报错；原样执行审阅参数后窗口内与过期线索均被消费，重新扫描为空
  const markMissing = await execCliCapture(
    ['mark-reviewed', '--workspace', wsRoot, '--data-dir', dataDir, '--json'],
    { now }
  );
  assert.equal(markMissing.exitCode, 1);
  assert.match(markMissing.json.error, /until-id/);
  assert.match(populatedScan.json.review.command, /--data-dir "/, '显式 --data-dir 时审阅命令必须透传同一数据目录');
  assert.match(populatedScan.json.evidenceCommand, /--data-dir "/);
  const markBadCutoff = await execCliCapture(
    ['mark-reviewed', '--workspace', wsRoot, '--until-id', '1', '--cutoff-ts', '0', '--data-dir', dataDir, '--json'],
    { now }
  );
  assert.equal(markBadCutoff.exitCode, 1);
  assert.match(markBadCutoff.json.error, /cutoff-ts/);
  const lockHeld = acquireExclusiveLock({ dataDir, pid: process.pid, now });
  try {
    const markLocked = await execCliCapture(
      [
        'mark-reviewed', '--workspace', wsRoot,
        '--until-id', String(populatedScan.json.review.untilId),
        '--cutoff-ts', String(populatedScan.json.review.cutoffTs),
        '--data-dir', dataDir, '--json'
      ],
      { now }
    );
    assert.equal(markLocked.exitCode, 1, '已有独占锁时 mark-reviewed 必须失败且不改库');
  } finally {
    releaseExclusiveLock(lockHeld);
  }
  const markRes = await execCliCapture(
    [
      'mark-reviewed', '--workspace', wsRoot,
      '--until-id', String(populatedScan.json.review.untilId),
      '--cutoff-ts', String(populatedScan.json.review.cutoffTs),
      '--data-dir', dataDir, '--json'
    ],
    { now: now + 1000 }
  );
  assert.equal(markRes.exitCode, 0);
  assert.equal(markRes.json.marked, 3);
  assert.equal(isExclusiveLockActive({ dataDir, now: now + 1000 }).active, false, '标记完成后必须释放独占锁');
  const afterScan = await execCliCapture(
    ['scan', '--workspace', wsRoot, '--data-dir', dataDir, '--json'],
    { now: now + 2000 }
  );
  assert.deepEqual(afterScan.json.clusters, []);
  assert.equal(afterScan.json.totals.pendingSignals, 0);
  assert.ok(afterScan.json.lastReviewAt);
});

test('evolution-cli import-proposals: 全接受(0)/重复去重/部分接受(2)/全拒绝或锁冲突(1)/list与status', async () => {
  const dataDir = makeTempDir('tg-cli-imp-data-');
  const wsRoot = makeTempDir('tg-cli-imp-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T12:00:00Z');

  // 1) 全部接受（exit 0）
  const validFile = join(wsRoot, 'valid-proposals.json');
  writeFileSync(
    validFile,
    JSON.stringify([
      {
        targetKind: 'memory_private',
        title: '统一使用正斜杠传入 git -C',
        rationale: 'Windows 双引号反斜杠易被转义',
        evidence: { count: 2, sessions: ['c1', 'c2'], commands: ['git -C D:/repo status'] },
        draftPayload: {
          category: 'cmd_pattern',
          guidance: '调用 git -C 时路径一律使用正斜杠',
          keywords: ['git', 'windows']
        }
      },
      {
        targetKind: 'checklist_item',
        title: '补齐 UTF-8 无 BOM 检查',
        rationale: '防 JSON 解析失败',
        evidence: { sessions: ['c1'] },
        draftPayload: {
          heading: '编码规范',
          item: '所有 JSON 配置禁止携带 UTF-8 BOM'
        }
      }
    ]),
    'utf8'
  );

  const resOk = await execCliCapture(
    ['import-proposals', '--workspace', wsRoot, '--file', validFile, '--data-dir', dataDir, '--json'],
    { now }
  );
  assert.equal(resOk.exitCode, 0);
  assert.equal(resOk.json.accepted, 2);
  assert.equal(resOk.json.deduplicated, 0);
  assert.deepEqual(resOk.json.rejected, []);
  assert.equal(isExclusiveLockActive({ dataDir, now }).active, false, '导入完成后必须释放独占锁');

  // 2) 重复导入同一批提案（去重不新增行，累加 evidence.count，exit 0）
  const resDup = await execCliCapture(
    ['import-proposals', '--workspace', wsRoot, '--file', validFile, '--data-dir', dataDir, '--json'],
    { now: now + 1000 }
  );
  assert.equal(resDup.exitCode, 0);
  assert.equal(resDup.json.accepted, 0);
  assert.equal(resDup.json.deduplicated, 2);
  assert.deepEqual(resDup.json.rejected, []);
  const pendingRows = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
  assert.equal(pendingRows.length, 2, '重复导入不得新增收件箱行');
  const memProposal = pendingRows.find((p) => p.targetKind === 'memory_private');
  assert.equal(memProposal.evidence.count, 4);

  // 3) 部分接受：1 条合法 + 1 条非法正则 hygiene_rule + 1 条越界 files（exit 2）
  const partialFile = join(wsRoot, 'partial-proposals.json');
  writeFileSync(
    partialFile,
    JSON.stringify([
      {
        targetKind: 'skill_draft',
        title: '健康检查自动化草案',
        rationale: '高频操作',
        draftPayload: {
          name: 'health_probe',
          content: '---\nname: health_probe\ndescription: probe\n---\n内容\n'
        }
      },
      {
        targetKind: 'hygiene_rule',
        title: '非法正则规则',
        rationale: '测试拦截',
        draftPayload: {
          pattern: '[unclosed(',
          message: 'bad',
          severity: 'block'
        }
      },
      {
        targetKind: 'hygiene_rule',
        title: '越界路径规则',
        rationale: '测试拦截',
        draftPayload: {
          pattern: 'secret',
          message: 'bad path',
          files: ['../outside.js'],
          severity: 'warn'
        }
      }
    ]),
    'utf8'
  );

  const resPartial = await execCliCapture(
    ['import-proposals', '--workspace', wsRoot, '--file', partialFile, '--data-dir', dataDir, '--json'],
    { now: now + 2000 }
  );
  assert.equal(resPartial.exitCode, 2, '部分接受必须返回退出码 2');
  assert.equal(resPartial.json.accepted, 1);
  assert.equal(resPartial.json.rejected.length, 2);
  assert.equal(resPartial.json.rejected[0].index, 1);
  assert.equal(resPartial.json.rejected[1].index, 2);

  // 4) 全部非法（exit 1）
  const allBadFile = join(wsRoot, 'all-bad.json');
  writeFileSync(
    allBadFile,
    JSON.stringify([
      { targetKind: 'unknown_kind', title: '未知类型', draftPayload: {} },
      { targetKind: 'hygiene_rule', title: '缺正则', draftPayload: { pattern: '(bad', message: 'm', severity: 'warn' } }
    ]),
    'utf8'
  );
  const resAllBad = await execCliCapture(
    ['import-proposals', '--workspace', wsRoot, '--file', allBadFile, '--data-dir', dataDir, '--json'],
    { now: now + 3000 }
  );
  assert.equal(resAllBad.exitCode, 1);
  assert.equal(resAllBad.json.accepted, 0);
  assert.equal(resAllBad.json.rejected.length, 2);

  // 5) 含 BOM 或损坏 JSON 文件（exit 1）
  const bomFile = join(wsRoot, 'bom.json');
  writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('[]', 'utf8')]));
  const resBom = await execCliCapture(
    ['import-proposals', '--workspace', wsRoot, '--file', bomFile, '--data-dir', dataDir, '--json'],
    { now: now + 3500 }
  );
  assert.equal(resBom.exitCode, 1);
  assert.match(resBom.json.error, /BOM/);

  // 6) 空数组 [] -> exit 0
  const emptyFile = join(wsRoot, 'empty.json');
  writeFileSync(emptyFile, '[]', 'utf8');
  const resEmpty = await execCliCapture(
    ['import-proposals', '--workspace', wsRoot, '--file', emptyFile, '--data-dir', dataDir, '--json'],
    { now: now + 3600 }
  );
  assert.equal(resEmpty.exitCode, 0);

  // 7) 独占锁冲突（exit 1）
  const lock = acquireExclusiveLock({ dataDir, pid: process.pid, now: now + 4000 });
  assert.equal(lock.acquired, true);
  try {
    const resLocked = await execCliCapture(
      ['import-proposals', '--workspace', wsRoot, '--file', validFile, '--data-dir', dataDir, '--json'],
      { now: now + 4500 }
    );
    assert.equal(resLocked.exitCode, 1, '已有独占锁时 import-proposals 必须失败返回退出码 1');
    assert.equal(resLocked.json.ok, false);
  } finally {
    releaseExclusiveLock(lock);
  }

  // 8) list 与 status
  const resList = await execCliCapture(
    ['list', '--workspace', wsRoot, '--status', 'pending', '--data-dir', dataDir, '--json'],
    { now: now + 5000 }
  );
  assert.equal(resList.exitCode, 0);
  assert.equal(resList.json.count, 3);
  assert.equal(resList.json.proposals.length, 3);

  const resStatus = await execCliCapture(
    ['status', '--data-dir', dataDir, '--json'],
    { now: now + 5000 }
  );
  assert.equal(resStatus.exitCode, 0);
  assert.equal(resStatus.json.dbExists, true);
  assert.equal(resStatus.json.summary.inboxByStatus.pending, 3);
  assert.equal(resStatus.json.exclusiveLock.active, false);

  // 9) 真实子进程调用 smoke test
  const child = spawnSync(
    process.execPath,
    [CLI_PATH, 'status', '--data-dir', dataDir, '--json'],
    { encoding: 'utf8', timeout: 5000 }
  );
  assert.equal(child.status, 0);
  const childJson = JSON.parse(child.stdout);
  assert.equal(childJson.ok, true);
  assert.equal(childJson.summary.inboxByStatus.pending, 3);
});

test('回归 Major-4: import-proposals 校验 workspaceHash 与 --workspace 匹配，拒绝跨工作区窜写', async () => {
  const dataDir = makeTempDir('tg-cli-wshash-data-');
  const wsA = makeTempDir('tg-cli-wshash-a-');
  const wsB = makeTempDir('tg-cli-wshash-b-');
  const wsHashA = computeWorkspaceHash(wsA);
  const wsHashB = computeWorkspaceHash(wsB);
  const now = Date.parse('2026-12-10T14:00:00Z');

  // 1. 单条携带不匹配 workspaceHash -> 拒绝，返回 1，且不落入 wsHashB 分区
  const mismatchOnlyFile = join(wsA, 'mismatch-only.json');
  writeFileSync(
    mismatchOnlyFile,
    JSON.stringify([
      {
        workspaceHash: wsHashB,
        targetKind: 'memory_private',
        title: '跨工作区伪造提案',
        rationale: '不应落入错误分区',
        draftPayload: { guidance: 'g' }
      }
    ]),
    'utf8'
  );

  const resMismatch = await execCliCapture(
    ['import-proposals', '--workspace', wsA, '--file', mismatchOnlyFile, '--data-dir', dataDir, '--json'],
    { now }
  );
  assert.equal(resMismatch.exitCode, 1);
  assert.equal(resMismatch.json.ok, false);
  assert.equal(resMismatch.json.accepted, 0);
  assert.equal(resMismatch.json.rejected.length, 1);
  assert.equal(resMismatch.json.rejected[0].index, 0);
  assert.match(resMismatch.json.rejected[0].reason, /workspaceHash/);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHashB }).length, 0, '绝不能写入伪造 workspaceHash 分区');
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHashA }).length, 0);

  // 2. 混合不匹配项、省略 workspaceHash 项与一致 workspaceHash 项 -> 返回 2，合法两项入库 wsHashA
  const mixedFile = join(wsA, 'mixed-wshash.json');
  writeFileSync(
    mixedFile,
    JSON.stringify([
      {
        workspaceHash: wsHashB,
        targetKind: 'memory_private',
        title: '被拒跨区提案',
        rationale: '应被拒',
        draftPayload: { guidance: 'bad' }
      },
      {
        targetKind: 'memory_private',
        title: '省略 workspaceHash 合法提案',
        rationale: '应归入 wsA',
        draftPayload: { guidance: 'ok-omitted' }
      },
      {
        workspaceHash: wsHashA,
        targetKind: 'checklist_item',
        title: '匹配 workspaceHash 合法提案',
        rationale: '应归入 wsA',
        draftPayload: { heading: '核对', item: 'ok-matched' }
      }
    ]),
    'utf8'
  );

  const resMixed = await execCliCapture(
    ['import-proposals', '--workspace', wsA, '--file', mixedFile, '--data-dir', dataDir, '--json'],
    { now: now + 1000 }
  );
  assert.equal(resMixed.exitCode, 2);
  assert.equal(resMixed.json.ok, true);
  assert.equal(resMixed.json.accepted, 2);
  assert.equal(resMixed.json.rejected.length, 1);
  assert.equal(resMixed.json.rejected[0].index, 0);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHashB }).length, 0);

  const listedA = await execCliCapture(
    ['list', '--workspace', wsA, '--status', 'pending', '--data-dir', dataDir, '--json'],
    { now: now + 2000 }
  );
  assert.equal(listedA.exitCode, 0);
  assert.equal(listedA.json.count, 2);
  const titlesA = new Set(listedA.json.proposals.map((p) => p.title));
  assert.ok(titlesA.has('省略 workspaceHash 合法提案'));
  assert.ok(titlesA.has('匹配 workspaceHash 合法提案'));
});
