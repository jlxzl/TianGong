/**
 * DSH 复审与硬约束（H06 / H03）单元测试
 *
 * 覆盖：整组审批与版本校验（冲突时整组不写）、合并目标的同范围与未删除校验、
 * 规则补丁的审批哈希拒绝与撤销冲突保留原件、守卫选项与近七天匹配预览的可用性，
 * 以及七个控制台操作的注册、调用与卸载。
 *
 * 全部使用临时数据目录与合成提案；不联网、不跑模型、不读写真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createInboxProposal, listInboxProposals } from '../src/core/evolution-store.mjs';
import { approveRulePatch, previewRulePatch } from '../src/core/rule-patch.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { getConsoleOp, listConsoleOps, registerEvolutionConsoleOps, registerReviewConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import {
  getGuardOptions, listRulePatches, proposalVersion, reviewMemoriesBatch
} from '../src/hosts/dsh/evolution-review.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const OTHER_WORKSPACE_HASH = 'abcdef0123456789';
const REVIEW_OPS = [
  'evolution.applyRulePatchNow',
  'evolution.cancelRulePatch',
  'evolution.getGuardOptions',
  'evolution.listRulePatches',
  'evolution.reconsider',
  'evolution.reviewMemories',
  'evolution.undoRulePatch'
];

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# 合成项目\n');
  const runtime = createRuntime({ dataDir, workspace }, { version: '0.26.0' });
  const ctx = { get: () => undefined };
  const disposeEvolution = registerEvolutionConsoleOps(ctx, runtime);
  // 个别用例要自己验证装配与卸载，先不注册复审操作。
  const disposeReview = options.review === false ? () => {} : registerReviewConsoleOps(runtime);
  t.after(() => {
    disposeReview();
    disposeEvolution();
  });
  return { root, dataDir, workspace, runtime, ctx, wsHash: workspaceHash(workspace) };
}

/** 合成一条项目私有记忆提案；标题即去重键的一部分，保证两条提案不会互相去重。 */
function seed(f, title, options = {}) {
  const out = createInboxProposal({
    targetKind: 'memory_private',
    title,
    rationale: '合成提案，用于验证整组复审',
    workspaceHash: options.workspaceHash === undefined ? f.wsHash : options.workspaceHash,
    dedupeKey: `synthetic:${title}`,
    draftPayload: {
      title,
      guidance: '汇报时先给结论，再列验证结果与依据。',
      category: 'feedback',
      memoryType: 'feedback',
      why: '方便快速确认结果',
      howToApply: '本项目汇报与收尾时'
    }
  }, { dataDir: f.dataDir });
  assert.ok(out.id, out.reason);
  return out.id;
}

function itemOf(f, id) {
  const [proposal] = listInboxProposals({ dataDir: f.dataDir, proposalId: id });
  assert.ok(proposal, `提案 #${id} 必须存在`);
  return { id, version: proposalVersion(proposal) };
}

function statusOf(f, id) {
  const [proposal] = listInboxProposals({ dataDir: f.dataDir, proposalId: id });
  return proposal ? proposal.status : '';
}

async function inbox(f, status = 'pending') {
  return getConsoleOp('evolution.inbox').handler(f.runtime, { status, limit: 20 });
}

test('整组通过：版本一致时整条批量落地，收件箱清空并建出记忆', async t => {
  const f = fixture(t);
  const first = seed(f, '先给结论');
  const second = seed(f, '先列验证');
  const before = await inbox(f);
  assert.equal(before.items.length, 2);
  // 面板从 evolution.inbox 拿到的版本可以直接交给整组复审（两处版本算法一致）。
  const ids = before.items.map((item) => ({ id: item.id, version: item.version }));

  const result = await getConsoleOp('evolution.reviewMemories').handler(f.runtime, {
    ids, decision: 'approve', reason: '同一主题整组采纳', workspaceRoot: f.workspace
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.decision, 'approve');
  assert.equal(result.applied, 2);
  for (const item of result.items) {
    assert.equal(item.ok, true);
    assert.equal(item.status, 'approved');
    assert.ok(item.memoryId > 0, '审批落地后必须给出记忆编号');
    assert.ok(item.version, '落地后必须给出新的提案版本');
  }
  assert.equal(statusOf(f, first), 'approved');
  assert.equal(statusOf(f, second), 'approved');
  assert.equal((await inbox(f)).items.length, 0);
  const approvedList = await inbox(f, 'approved');
  assert.equal(approvedList.items.length, 2);
  // 落地后的版本与面板从收件箱读到的一致，便于下一次操作继续校验版本。
  for (const item of result.items) {
    const listed = approvedList.items.find((entry) => entry.id === item.id);
    assert.equal(item.version, listed.version);
  }
});

test('单条版本冲突：整组返回 stale，另一条也不写入', async t => {
  const f = fixture(t);
  const first = seed(f, '版本冲突一');
  const second = seed(f, '版本冲突二');
  const good = itemOf(f, first);

  const result = await getConsoleOp('evolution.reviewMemories').handler(f.runtime, {
    ids: [good, { id: second, version: 'deadbeefdeadbeef' }],
    decision: 'approve',
    workspaceRoot: f.workspace
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'stale', `整组冲突必须返回 stale：${JSON.stringify(result)}`);
  assert.equal(result.items.length, 2);
  assert.equal(result.verified, 1);
  assert.equal(result.items.find((item) => item.id === second).reason, 'version_mismatch');
  // 冲突时两条都不写。
  assert.equal(statusOf(f, first), 'pending');
  assert.equal(statusOf(f, second), 'pending');
  assert.equal((await inbox(f)).items.length, 2);

  // 缺少版本依据同样整组拒绝，不能拿「当前状态」当作批准依据。
  const noVersion = await getConsoleOp('evolution.reviewMemories').handler(f.runtime, {
    ids: [first, second], decision: 'approve', workspaceRoot: f.workspace
  });
  assert.equal(noVersion.code, 'stale');
  assert.deepEqual(noVersion.items.map((item) => item.reason), ['version_required', 'version_required']);
  assert.equal(statusOf(f, first), 'pending');

  // 驳回同样要求理由，缺理由时是参数错误而不是静默通过。
  await assert.rejects(
    async () => getConsoleOp('evolution.reviewMemories').handler(f.runtime, {
      ids: [good], decision: 'reject'
    }),
    (error) => error.code === 'INVALID_ARGUMENT'
  );
});

test('合并：目标必须同范围且未删除，三类不合规都整组不写', async t => {
  const f = fixture(t);
  const source = seed(f, '合并来源');
  const target = seed(f, '合并目标');
  const otherScope = seed(f, '跨范围目标', { workspaceHash: OTHER_WORKSPACE_HASH });
  const rejected = seed(f, '已驳回目标');
  const sourceItem = itemOf(f, source);
  const op = getConsoleOp('evolution.reviewMemories');

  const missing = await op.handler(f.runtime, {
    ids: [sourceItem], decision: 'merge', reason: '并入更完整的一条', mergeInto: 999999
  });
  assert.equal(missing.code, 'stale');
  assert.equal(missing.items[0].reason, 'merge_target_missing');

  const acrossScope = await op.handler(f.runtime, {
    ids: [sourceItem], decision: 'merge', reason: '并入更完整的一条', mergeInto: otherScope
  });
  assert.equal(acrossScope.code, 'stale');
  assert.equal(acrossScope.items[0].reason, 'merge_scope_mismatch');

  // 先把待并入的目标驳回，再尝试并入：已删除的目标不能承接合并。
  const rejectedResult = await op.handler(f.runtime, {
    ids: [itemOf(f, rejected)], decision: 'reject', reason: '重复内容，剔除'
  });
  assert.equal(rejectedResult.ok, true, rejectedResult.reason);
  const deleted = await op.handler(f.runtime, {
    ids: [sourceItem], decision: 'merge', reason: '并入更完整的一条', mergeInto: rejected
  });
  assert.equal(deleted.code, 'stale');
  assert.equal(deleted.items[0].reason, 'merge_target_rejected');

  // 三次失败都不能改动来源提案。
  assert.equal(statusOf(f, source), 'pending');

  const merged = await op.handler(f.runtime, {
    ids: [sourceItem], decision: 'merge', reason: '并入更完整的一条', mergeInto: target
  });
  assert.equal(merged.ok, true, merged.reason);
  assert.equal(merged.mergeInto, target);
  assert.equal(merged.items[0].status, 'rejected');
  assert.equal(merged.items[0].mergedInto, target);
  // 合并只登记归属：来源收口，目标仍是待审原件，不被改写。
  assert.equal(statusOf(f, source), 'rejected');
  assert.equal(statusOf(f, target), 'pending');
});

test('规则补丁：审批哈希不符拒绝，撤销遇到手改原件时保留原件', async t => {
  const f = fixture(t);
  const ruleText = '提交前先检查接口。';
  const created = createInboxProposal({
    targetKind: 'rule_patch',
    title: ruleText,
    workspaceHash: f.wsHash,
    draftPayload: { target: 'project', text: ruleText }
  }, { dataDir: f.dataDir });
  assert.ok(created.id, created.reason);

  const ruleOptions = {
    dataDir: f.dataDir, appDataDir: '', pluginRoot: '', proposalId: created.id,
    workspaceRoot: f.workspace, confirmProject: true, settings: null
  };
  const preview = previewRulePatch(ruleOptions);
  assert.equal(preview.ok, true, preview.reason);
  assert.ok(preview.approvalHash, '预览必须给出可审批的哈希');
  // 模拟 AG 面板的排队场景：宿主热缓存时先入队，再由一次放行执行。
  const queued = approveRulePatch({
    ...ruleOptions, approvalHash: preview.approvalHash, cacheStateFn: () => ({ cold: false, reason: 'warm' })
  });
  assert.equal(queued.status, 'queued');

  const listed = await getConsoleOp('evolution.listRulePatches').handler(f.runtime, { proposalId: created.id });
  assert.equal(listed.ok, true);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].approvalHash, preview.approvalHash);
  assert.equal(listed.items[0].status, 'queued');

  const applyOp = getConsoleOp('evolution.applyRulePatchNow');
  await assert.rejects(
    async () => applyOp.handler(f.runtime, { id: created.id, approvalHash: '0'.repeat(64), confirmProject: true }),
    (error) => error.code === 'APPROVAL_HASH_MISMATCH'
  );
  await assert.rejects(
    async () => applyOp.handler(f.runtime, { id: created.id, confirmProject: true }),
    (error) => error.code === 'APPROVAL_HASH_REQUIRED'
  );

  const applied = await applyOp.handler(f.runtime, {
    id: created.id, approvalHash: preview.approvalHash, confirmProject: true
  });
  assert.equal(applied.ok, true, applied.reason);
  assert.equal(applied.status, 'applied');
  const ruleFile = join(f.workspace, '.agents', 'rules', 'tiangong.md');
  const written = readFileSync(ruleFile, 'utf8');
  assert.match(written, /提交前先检查接口/);

  // 手改原件后再撤销：共享实现核对原件字节，冲突时保留手改内容并返回冲突码。
  writeFileSync(ruleFile, written + '- 手写一行\n');
  const handEdited = readFileSync(ruleFile, 'utf8');
  await assert.rejects(
    async () => getConsoleOp('evolution.undoRulePatch').handler(f.runtime, {
      id: created.id, approvalHash: preview.approvalHash, confirmProject: true
    }),
    (error) => error.code === 'UNDO_CONFLICT'
  );
  assert.equal(readFileSync(ruleFile, 'utf8'), handEdited, '撤销冲突必须保留原件字节');
  const afterUndo = await getConsoleOp('evolution.listRulePatches').handler(f.runtime, { proposalId: created.id });
  assert.equal(afterUndo.items[0].status, 'undo_conflict');

  // 取消只处理排队补丁，不动规则文件。
  await assert.rejects(
    async () => getConsoleOp('evolution.cancelRulePatch').handler(f.runtime, { id: created.id }),
    (error) => error.code === 'NOT_PENDING'
  );

  // 排队中的补丁可以被取消：状态收口，规则文件保持当前字节。
  // 这里改用全局规则文件：项目文件上一条补丁处于撤销冲突，共享实现会按「有较新补丁」拒绝再预览。
  const secondText = '发布前更新变更记录。';
  const second = createInboxProposal({
    targetKind: 'rule_patch',
    title: secondText,
    workspaceHash: '',
    draftPayload: { target: 'global', text: secondText }
  }, { dataDir: f.dataDir });
  assert.ok(second.id, second.reason);
  const secondOptions = { ...ruleOptions, proposalId: second.id, confirmProject: false };
  const secondPreview = previewRulePatch(secondOptions);
  assert.equal(secondPreview.ok, true, secondPreview.reason);
  assert.equal(approveRulePatch({
    ...secondOptions, approvalHash: secondPreview.approvalHash,
    cacheStateFn: () => ({ cold: false, reason: 'warm' })
  }).status, 'queued');
  const cancelled = await getConsoleOp('evolution.cancelRulePatch').handler(f.runtime, {
    id: second.id, approvalHash: secondPreview.approvalHash
  });
  assert.equal(cancelled.ok, true, cancelled.reason);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(readFileSync(ruleFile, 'utf8'), handEdited, '取消补丁不能改动规则文件');
  assert.equal(existsSync(join(f.dataDir, '.tiangong-home', 'rules', 'global.md')), false,
    '取消排队补丁不能创建全局规则文件');
});

test('守卫选项：缺记忆编号时 supported:false，有会话来源时给出真实匹配计数', async t => {
  const f = fixture(t);
  const missingId = await getGuardOptions(f.runtime, {});
  assert.equal(missingId.supported, false);
  assert.equal(missingId.code, 'INVALID_ARGUMENT');
  assert.match(missingId.reason, /memoryId/);
  assert.deepEqual(missingId.options, []);
  assert.equal(missingId.preview.supported, false);

  await assert.rejects(
    async () => getConsoleOp('evolution.getGuardOptions').handler(f.runtime, {}),
    (error) => error.code === 'INVALID_ARGUMENT'
  );

  // 造一条真实记忆后才有守卫选项可用。
  const memoryProposal = seed(f, '守卫候选经验');
  const approved = reviewMemoriesBatch(f.runtime, {
    ids: [{ id: memoryProposal, version: itemOf(f, memoryProposal).version }],
    decision: 'approve',
    workspaceRoot: f.workspace
  });
  assert.equal(approved.ok, true, approved.reason);
  const memoryId = approved.items[0].memoryId;
  assert.ok(memoryId > 0);

  const withoutSource = await getGuardOptions(f.runtime, { memoryId });
  assert.equal(withoutSource.supported, true, withoutSource.reason);
  assert.ok(withoutSource.options.length > 0, '校准通过的模式必须作为可选项返回');
  assert.ok(withoutSource.calibration && withoutSource.calibration.total > 0);
  assert.equal(withoutSource.preview.supported, false);
  assert.equal(withoutSource.preview.code, 'SESSION_QUERY_UNAVAILABLE');
  assert.equal(withoutSource.review.supported, false);
  assert.equal(withoutSource.review.checked, 0, '没有可回核记录时不能伪造统计');

  // 注入合成会话来源：近七天两条命令，一条命中 python heredoc 模式。
  const now = Date.now();
  const commands = ["python - <<'PY'\nprint(1)\nPY", 'git status'];
  const sessionQuery = {
    async listSessions() {
      return [{ header: { id: 's-1', createdAt: now - 60_000 } }];
    },
    async readSession(id) {
      assert.equal(id, 's-1');
      return {
        session: { id, header: { id, createdAt: now - 60_000 } },
        events: commands.map((command, index) => ({
          type: 'tool/call',
          time: now - 30_000 + index,
          data: { name: 'pwsh', callId: `call-${index}`, arguments: JSON.stringify({ command }) }
        }))
      };
    }
  };
  const withSource = await getGuardOptions(f.runtime, {
    memoryId, ctx: { get: (name) => (name === 'sessionQuery' ? sessionQuery : undefined) }
  });
  assert.equal(withSource.supported, true, withSource.reason);
  assert.equal(withSource.preview.supported, true, withSource.preview.reason);
  assert.equal(withSource.preview.days, 7);
  assert.equal(withSource.preview.sessions, 1);
  assert.equal(withSource.preview.commands, 2);
  assert.equal(withSource.preview.matched, 1);
  const heredoc = withSource.preview.patterns.find((item) => item.pattern === 'python :heredoc');
  assert.ok(heredoc, '预览必须按候选模式逐项给出计数');
  assert.equal(heredoc.count, 1);
});

test('控制台：七个复审操作注册、只读证据与剔除项核对，卸载后全部注销', async t => {
  const f = fixture(t);
  const names = listConsoleOps();
  for (const name of REVIEW_OPS) assert.ok(names.includes(name), `缺少控制台操作：${name}`);

  // 不带 decision 时是只读复审证据，不写库。
  const evidence = await getConsoleOp('evolution.reviewMemories').handler(f.runtime, {});
  assert.equal(evidence.ok, true, evidence.reason);
  assert.ok(Array.isArray(evidence.topics));
  assert.ok(Array.isArray(evidence.candidates));

  // 定点改判：没有对应的剔除记录时如实返回未找到，不伪造启动。
  const reconsider = await getConsoleOp('evolution.reconsider').handler(f.runtime, { decisionId: 999999 });
  assert.equal(reconsider.ok, false);
  assert.equal(reconsider.code, 'DECISION_NOT_FOUND');
  await assert.rejects(
    async () => getConsoleOp('evolution.reconsider').handler(f.runtime, {}),
    (error) => error.code === 'INVALID_ARGUMENT'
  );

  // 整组改判在预检阶段就要求剔除项编号，缺编号时不写库。
  const proposal = seed(f, '改判来源');
  const noDecision = reviewMemoriesBatch(f.runtime, {
    ids: [{ id: proposal, version: itemOf(f, proposal).version }], decision: 'reconsider'
  });
  assert.equal(noDecision.code, 'stale');
  assert.equal(noDecision.items[0].reason, 'decision_required');
  assert.equal(statusOf(f, proposal), 'pending');
});

test('控制台操作可重复装配与卸载，不残留注册', async t => {
  const f = fixture(t, { review: false });
  const dispose = registerReviewConsoleOps(f.runtime);
  assert.ok(getConsoleOp('evolution.reviewMemories'));
  for (const name of REVIEW_OPS) assert.ok(getConsoleOp(name), `缺装配：${name}`);
  dispose();
  assert.equal(getConsoleOp('evolution.reviewMemories'), undefined);
  assert.equal(getConsoleOp('evolution.getGuardOptions'), undefined);
  assert.equal(getConsoleOp('evolution.listRulePatches'), undefined);

  // 列表在无补丁时为稳定空数组，不抛错。
  const empty = listRulePatches(f.runtime, {});
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.items, []);
});

test('守卫预览：会话读取失败不得静默跳过，全部失败报不可知，部分失败带 partial 计数', async t => {
  const f = fixture(t);
  const proposalId = seed(f, '守卫预览读取失败候选');
  const approved = reviewMemoriesBatch(f.runtime, {
    ids: [{ id: proposalId, version: itemOf(f, proposalId).version }],
    decision: 'approve',
    workspaceRoot: f.workspace
  });
  assert.equal(approved.ok, true, approved.reason);
  const memoryId = approved.items[0].memoryId;
  const now = Date.now();

  const allFailingQuery = {
    async listSessions() {
      return [{ header: { id: 'bad-1', createdAt: now - 60_000 } }];
    },
    async readSession() {
      throw new Error('会话文件损坏');
    }
  };
  const allFailed = await getGuardOptions(f.runtime, {
    memoryId, now, ctx: { get: (name) => (name === 'sessionQuery' ? allFailingQuery : undefined) }
  });
  assert.equal(allFailed.preview.supported, false, '所有会话都读不到时不能声称 supported:true');
  assert.equal(allFailed.preview.code, 'SESSION_READ_FAILED');
  assert.equal(allFailed.preview.failed, 1);
  assert.equal(allFailed.preview.partial, true);
  assert.match(allFailed.preview.reason, /读取 1 个会话失败/);

  // 部分失败：读到的会话仍给出计数，但必须标 partial 与失败数，reason 非空。
  const partialQuery = {
    async listSessions() {
      return [
        { header: { id: 'ok-1', createdAt: now - 60_000 } },
        { header: { id: 'bad-2', createdAt: now - 50_000 } }
      ];
    },
    async readSession(id) {
      if (id === 'bad-2') throw new Error('会话文件损坏');
      return {
        session: { id, header: { id, createdAt: now - 60_000 } },
        events: [{
          type: 'tool/call',
          time: now - 30_000,
          data: { name: 'pwsh', callId: 'call-1', arguments: JSON.stringify({ command: 'git status' }) }
        }]
      };
    }
  };
  const partial = await getGuardOptions(f.runtime, {
    memoryId, now, ctx: { get: (name) => (name === 'sessionQuery' ? partialQuery : undefined) }
  });
  assert.equal(partial.preview.supported, true);
  assert.equal(partial.preview.partial, true);
  assert.equal(partial.preview.failed, 1);
  assert.equal(partial.preview.sessions, 2);
  assert.equal(partial.preview.commands, 1);
  assert.match(partial.preview.reason, /1 个会话读取失败/);
});
