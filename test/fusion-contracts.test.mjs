import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  GUARD_RULE_CATALOG,
  RULE_LABELS,
  getGuardRuleCatalogMap,
  getGuardRuleLabel,
  getGuardRuleMeta,
  listBlockingGuardRules
} from '../src/core/guard-rule-catalog.mjs';
import {
  REPAIR_CAUSATION_NOTICE,
  buildRepairDigest,
  evaluateRepairStall,
  formatRepairDigestLines,
  normalizeRepairObservation,
  parseReviewVerdict
} from '../src/core/repair-convergence.mjs';
import {
  detectCrossSliceImplicitCoupling,
  queryCodegraphDependencies
} from '../src/core/codegraph-query.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

const APP_TS_ORIGINAL_RULE_KEYS = [
  'block_3p_model_switch',
  'block_3p_swarm_add',
  'block_duplicate_same_model_switch',
  'block_large_ctx_model_switch',
  'quota_swarm_block_add',
  'quota_subagent_block_invoke',
  'quota_workflow_block_run',
  'enforce_monitor_model',
  'autofill_swarm_model',
  'require_explicit_swarm_model',
  'enforce_research_subagent_model',
  'override_subagent_flash',
  'cold_start_breaker',
  'child_context_compaction_guard',
  'quota_hard_wind_down',
  'quota_swarm_soft_freeze',
  'quota_child_brake',
  'quota_child_soft_brake',
  'stop_require_review_loop',
  'daily_review_before_commit',
  'repo_hygiene_before_commit',
  'stop_require_daily_review',
  'stop_require_live_verification',
  'require_swarm_blueprint',
  'coordinator_write_lock',
  'block_blueprint_wave0_unfrozen',
  'block_blueprint_scope_conflict',
  'stop_blueprint_incomplete',
  'swarm_plan_drift_remind',
  'cycle_should_yield',
  'cycle_block_next_phase_in_old_session',
  'cycle_stop_require_yield',
  'session_context_health_remind',
  'blueprint_session_cycled',
  'blueprint_cycle_hard_stopped',
  'blueprint_cycle_paused_low_quota',
  'blueprint_cycle_orphan_spawn',
  'blueprint_cycle_spawn_unconfirmed',
  'blueprint_cycle_spawn_failed',
  'single_session_delegate_allow',
  'single_session_delegate_guard',
  'route_delegate_subagent_model',
  'safety_fence_fs',
  'safety_fence_secret',
  'safety_fence_sql',
  'safety_fence_git',
  'silent_mode',
  'quiet_hour',
  'cache_unexpected_drop',
  'auto_update'
];

const REQUIRED_CLI_REJECTION_CODES = [
  'REPAIR_CIRCUIT_BREAKER',
  'REPAIR_HARD_STOP',
  'BUILD_FAILURE_EVIDENCE_REQUIRED',
  'SCOPE_CONFLICT',
  'HANDOVER_UNPROVEN',
  'OUT_OF_SCOPE_DIRTY',
  'ACTIVE_WORKERS_REMAIN',
  'STRUCTURAL_BLOCKER'
];

const VALID_SURFACES = new Set(['PreToolUse', 'Stop', 'PreInvocation', 'Sidecar', 'CLI']);

function createTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createCodegraphFixture({ workspaceDir, files = [], nodes = [], edges = [] }) {
  const cgDir = join(workspaceDir, '.codegraph');
  mkdirSync(cgDir, { recursive: true });
  const dbPath = join(cgDir, 'codegraph.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE files (
        path TEXT PRIMARY KEY,
        content_hash TEXT,
        language TEXT,
        size INTEGER,
        modified_at REAL,
        indexed_at REAL
      );
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY,
        kind TEXT,
        name TEXT,
        qualified_name TEXT,
        file_path TEXT,
        is_exported INTEGER
      );
      CREATE TABLE edges (
        id TEXT PRIMARY KEY,
        source TEXT,
        target TEXT,
        kind TEXT,
        line INTEGER,
        col INTEGER
      );
    `);

    const insertFile = db.prepare(
      'INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const f of files) {
      insertFile.run(
        f.path,
        f.content_hash || 'h0',
        f.language || 'javascript',
        f.size,
        f.modified_at,
        f.indexed_at ?? f.modified_at
      );
    }

    const insertNode = db.prepare(
      'INSERT INTO nodes (id, kind, name, qualified_name, file_path, is_exported) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const n of nodes) {
      insertNode.run(
        n.id,
        n.kind || 'function',
        n.name || n.id,
        n.qualified_name || n.id,
        n.file_path,
        n.is_exported ?? 1
      );
    }

    const insertEdge = db.prepare(
      'INSERT INTO edges (id, source, target, kind, line, col) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const e of edges) {
      insertEdge.run(e.id, e.source, e.target, e.kind || 'imports', e.line ?? 1, e.col ?? 1);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe('guard-rule-catalog-v1', () => {
  it('保持 100% 纯 JS（无 node:* 导入、无 innerHTML/emoji）并冻结导出', () => {
    const src = readFileSync(join(REPO_ROOT, 'src', 'core', 'guard-rule-catalog.mjs'), 'utf8');
    assert.equal(src.charCodeAt(0) === 0xfeff, false, '源码不得带 UTF-8 BOM');
    assert.equal(/\bfrom\s+['"]node:/.test(src), false, '严禁导入任何 node:* 模块');
    assert.equal(/\bimport\s/.test(src), false, '应保持零外部与零模块导入以确保 browser 打包纯净');
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, '严禁出现 DOM 危险写入原语');
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, '严禁包含 emoji');
    assert.equal(Object.isFrozen(GUARD_RULE_CATALOG), true);
    assert.equal(Object.isFrozen(RULE_LABELS), true);
    assert.equal(Object.isFrozen(listBlockingGuardRules()), true);
  });

  it('完整覆盖原 src/ui/app.ts 全部 50 个 RULE_LABELS 键、新增 Hook 规则与核心 CLI 拒绝码', () => {
    const ids = new Set();
    for (const item of GUARD_RULE_CATALOG) {
      assert.equal(typeof item.id, 'string');
      assert.ok(item.id.length > 0);
      assert.equal(ids.has(item.id), false, `重复登记规则 ID：${item.id}`);
      ids.add(item.id);
      assert.equal(typeof item.label, 'string');
      assert.ok(item.label.length > 0, `规则 ${item.id} 缺少中文标签`);
      assert.ok(VALID_SURFACES.has(item.surface), `规则 ${item.id} surface 非法：${item.surface}`);
      assert.equal(typeof item.blocking, 'boolean');
      assert.equal(RULE_LABELS[item.id], item.label);
    }

    for (const key of APP_TS_ORIGINAL_RULE_KEYS) {
      assert.ok(Object.hasOwn(RULE_LABELS, key), `缺少原 app.ts RULE_LABELS 键：${key}`);
      assert.ok(getGuardRuleMeta(key), `getGuardRuleMeta 缺少键：${key}`);
    }

    for (const code of REQUIRED_CLI_REJECTION_CODES) {
      const meta = getGuardRuleMeta(code);
      assert.ok(meta, `缺少蓝图 CLI 拒绝码：${code}`);
      assert.equal(meta.surface, 'CLI');
      assert.equal(meta.blocking, true);
    }

    for (const extraRule of [
      'block_3p_dispatch',
      'block_3p_workflow',
      'gateway_model_unbound',
      'enforce_workflow_model',
      'override_workflow_model',
      'workflow_blueprint_write_lock',
      'delegate_inflight_write_guard',
      'workflow_delegate_inflight_guard',
      'cold_start_model_switch',
      'cold_start_idle_terminate',
      'test_receipt_reuse_state_a',
      'test_receipt_reuse_state_b',
      'test_receipt_reuse_state_c',
      'test_craft_daily_full_guard',
      'monitor_paused_schedule_suppress',
      'monitor_paused_suppress'
    ]) {
      assert.ok(getGuardRuleMeta(extraRule), `缺少新增真实规则：${extraRule}`);
    }
  });

  it('所有 blocking 规则均完成事前告知锚点核验或显式标注 runtimeOnly / missingToldGap', () => {
    const fileCache = new Map();
    const readRepoText = (rel) => {
      if (!fileCache.has(rel)) {
        fileCache.set(rel, readFileSync(join(REPO_ROOT, rel), 'utf8'));
      }
      return fileCache.get(rel);
    };

    const blocking = listBlockingGuardRules();
    assert.ok(blocking.length > 20);

    for (const rule of blocking) {
      assert.equal(rule.blocking, true);
      const hasTold = Array.isArray(rule.toldIn) && rule.toldIn.length > 0 &&
        Array.isArray(rule.toldAnchors) && rule.toldAnchors.length > 0;
      const hasRuntimeOnly = Boolean(rule.runtimeOnly?.reason);
      const hasGap = Boolean(rule.missingToldGap);
      assert.ok(
        hasTold || hasRuntimeOnly || hasGap,
        `blocking 规则 ${rule.id} 必须具备 toldIn+toldAnchors、runtimeOnly 或 missingToldGap 之一`
      );
      if (hasTold) {
        const fileTexts = rule.toldIn.map((rel) => ({ rel, text: readRepoText(rel) }));
        for (const anchor of rule.toldAnchors) {
          assert.ok(
            fileTexts.some(({ text }) => text.includes(anchor)),
            `规则 ${rule.id} 的 toldAnchor 未在任意单个 toldIn(${rule.toldIn.join(', ')}) 文件中找到真实原句：${anchor}`
          );
        }
      }
    }
  });

  it('查询辅助函数 Fail-Open 且 getGuardRuleCatalogMap 返回隔离拷贝', () => {
    assert.equal(getGuardRuleMeta(''), null);
    assert.equal(getGuardRuleMeta(null), null);
    assert.equal(getGuardRuleMeta('unknown_rule_xyz'), null);
    assert.equal(getGuardRuleLabel('block_3p_model_switch'), '禁切 3P 池');
    assert.equal(getGuardRuleLabel('unknown_rule_xyz'), 'unknown_rule_xyz');
    assert.equal(getGuardRuleLabel(undefined), '');

    const map = getGuardRuleCatalogMap();
    assert.ok(map instanceof Map);
    assert.equal(map.size, GUARD_RULE_CATALOG.length);
    map.delete('block_3p_model_switch');
    assert.ok(getGuardRuleMeta('block_3p_model_switch'), '外部修改返回 Map 不应污染内部索引');
  });
});

describe('repair-convergence-v1', () => {
  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);

  it('源码纯同步且零 node:sqlite 导入与 emoji', () => {
    const src = readFileSync(join(REPO_ROOT, 'src', 'core', 'repair-convergence.mjs'), 'utf8');
    assert.equal(src.charCodeAt(0) === 0xfeff, false);
    assert.equal(/\b(?:from\s+['"]node:sqlite['"]|import\s*\(\s*['"]node:sqlite['"]\s*\)|require\s*\(\s*['"]node:sqlite['"]\s*\))/.test(src), false, 'repair-convergence 严禁依赖 node:sqlite');
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, '严禁包含 emoji');
  });

  it('parseReviewVerdict 严格校验 clean pass、短正文、错摘要与 FAIL 多形态解析', () => {
    const cleanPass = parseReviewVerdict(
      `TG-REVIEW ${digestA} PASS 0/0/0\n已完整读回 3 个改动文件，状态机边界与异常分支均核实无误。`,
      digestA
    );
    assert.equal(cleanPass.valid, true);
    assert.equal(cleanPass.status, 'pass');
    assert.equal(cleanPass.isCleanPass, true);
    assert.equal(cleanPass.hasBody, true);
    assert.equal(cleanPass.countsKnown, true);
    assert.equal(cleanPass.critical, 0);
    assert.equal(cleanPass.major, 0);
    assert.equal(cleanPass.minor, 0);

    // 正文不足 10 字（或仅 TG-FINAL + 极短文字）绝不判定 clean pass
    const shortPass = parseReviewVerdict(`TG-REVIEW ${digestA} PASS 0/0/0\nTG-FINAL\nOK`, digestA);
    assert.equal(shortPass.isCleanPass, false);
    assert.equal(shortPass.hasBody, false);
    assert.equal(shortPass.valid, false);
    assert.equal(shortPass.status, 'invalid');

    // PASS 携带非零计数非法
    const nonZeroPass = parseReviewVerdict(
      `TG-REVIEW ${digestA} PASS 0/1/0\n存在一处边界问题但仍写了通过，这是违规格式。`,
      digestA
    );
    assert.equal(nonZeroPass.valid, false);
    assert.equal(nonZeroPass.isCleanPass, false);
    assert.equal(nonZeroPass.status, 'invalid');

    // 摘要不匹配拒绝
    const mismatch = parseReviewVerdict(
      `TG-REVIEW ${digestB} PASS 0/0/0\n已完整核对全部改动文件，未发现任何功能或并发问题。`,
      digestA
    );
    assert.equal(mismatch.valid, false);
    assert.equal(mismatch.status, 'invalid');
    assert.equal(mismatch.isCleanPass, false);

    // FAIL 首行直接带 C/M/m
    const failHeader = parseReviewVerdict(
      `TG-REVIEW ${digestA} FAIL 1/2/3\n发现空指针与状态回滚漏洞，需要按规格定向修复。`,
      digestA
    );
    assert.equal(failHeader.valid, true);
    assert.equal(failHeader.status, 'fail');
    assert.equal(failHeader.countsKnown, true);
    assert.deepEqual([failHeader.critical, failHeader.major, failHeader.minor], [1, 2, 3]);
    assert.equal(failHeader.isCleanPass, false);

    // FAIL 首行不带数字时从正文提取逐条维度（忽略非阻断技术债段落）
    const failBodyItems = parseReviewVerdict(
      [
        `TG-REVIEW ${digestA} FAIL`,
        '- [Critical] [INTRODUCED] src/a.mjs:18 空会话通配越权',
        '- [Major] [INTRODUCED] src/a.mjs:42 竞态覆写',
        '- [Minor] [INTRODUCED] src/a.mjs:75 错误码文案遗漏',
        '## 非阻断技术债清单',
        '- [Minor] [PRE-EXISTING] src/old.mjs:10 历史命名不一致'
      ].join('\n'),
      digestA
    );
    assert.equal(failBodyItems.valid, true);
    assert.equal(failBodyItems.status, 'fail');
    assert.equal(failBodyItems.countsKnown, true);
    assert.deepEqual([failBodyItems.critical, failBodyItems.major, failBodyItems.minor], [1, 1, 1]);

    // FAIL 既无首行数字也无正文维度 -> countsKnown: false
    const failUnknown = parseReviewVerdict(
      `TG-REVIEW ${digestA} FAIL\n实现与预期行为不一致，请核实边界条件后再提交复审。`,
      digestA
    );
    assert.equal(failUnknown.valid, true);
    assert.equal(failUnknown.status, 'fail');
    assert.equal(failUnknown.countsKnown, false);
    assert.deepEqual([failUnknown.critical, failUnknown.major, failUnknown.minor], [0, 0, 0]);

    // Windows CRLF 换行与正文三元组/键值维度提取
    const crlfPass = parseReviewVerdict(
      `TG-REVIEW ${digestA} PASS 0/0/0\r\n已按 CRLF 格式完整核对全部改动与边界条件，无缺陷。`,
      digestA
    );
    assert.equal(crlfPass.isCleanPass, true);
    assert.equal(crlfPass.valid, true);

    const failTripleBody = parseReviewVerdict(
      `TG-REVIEW ${digestA} FAIL\n本轮复核统计：2 Critical / 1 Major / 3 Minor，需按缺陷规格修复。`,
      digestA
    );
    assert.equal(failTripleBody.countsKnown, true);
    assert.deepEqual([failTripleBody.critical, failTripleBody.major, failTripleBody.minor], [2, 1, 3]);

    const failKvBody = parseReviewVerdict(
      `TG-REVIEW ${digestA} FAIL\nCritical: 0, Major: 2, Minor: 1\n具体位置见 src/a.mjs:12。`,
      digestA
    );
    assert.equal(failKvBody.countsKnown, true);
    assert.deepEqual([failKvBody.critical, failKvBody.major, failKvBody.minor], [0, 2, 1]);

    // 非字符串与缺失计数 PASS 均 Fail-Open 判无效
    assert.equal(parseReviewVerdict(null).status, 'invalid');
    assert.equal(parseReviewVerdict(`TG-REVIEW ${digestA} PASS\n超过十个字但缺少三元组计数。`, digestA).isCleanPass, false);

    // PASS 洁净首行严格拒绝 00/0/0、多空格与尾随空格（与 blueprint-evidence.mjs 一致）
    const validBody = '已完整核对全部改动文件与边界条件，未发现缺陷。';
    assert.equal(parseReviewVerdict(`TG-REVIEW ${digestA} PASS 00/0/0\n${validBody}`, digestA).isCleanPass, false);
    assert.equal(parseReviewVerdict(`TG-REVIEW  ${digestA} PASS 0/0/0\n${validBody}`, digestA).isCleanPass, false);
    assert.equal(parseReviewVerdict(`TG-REVIEW ${digestA} PASS 0/0/0 \n${validBody}`, digestA).isCleanPass, false);

    // FAIL 0/0/0 矛盾计数转入正文维度提取（有正文维度取正文，无则 countsKnown: false）
    const failZeroWithBody = parseReviewVerdict(
      `TG-REVIEW ${digestA} FAIL 0/0/0\n- [Major] [INTRODUCED] src/a.mjs:10 缺少边界空值校验`,
      digestA
    );
    assert.equal(failZeroWithBody.status, 'fail');
    assert.equal(failZeroWithBody.countsKnown, true);
    assert.deepEqual([failZeroWithBody.critical, failZeroWithBody.major, failZeroWithBody.minor], [0, 1, 0]);

    const failZeroNoBody = parseReviewVerdict(
      `TG-REVIEW ${digestA} FAIL 0/0/0\n存在实现问题需要重新核对，但未给出具体级别数量。`,
      digestA
    );
    assert.equal(failZeroNoBody.status, 'fail');
    assert.equal(failZeroNoBody.countsKnown, false);

    // 二级单键命中（Critical: 0）回退三级，且三级不把 Markdown 标题与普通陈述句误计为缺陷
    const failHeadingAndSingleKv = parseReviewVerdict(
      [
        `TG-REVIEW ${digestA} FAIL`,
        'Critical: 0',
        '## Critical 缺陷',
        'Major 问题需要后续关注但这里不是结构化条目',
        '- [Major] [INTRODUCED] src/a.mjs:22 实际阻断缺陷',
        '[Minor] [INTRODUCED] src/a.mjs:35 行首方括号缺陷'
      ].join('\n'),
      digestA
    );
    assert.equal(failHeadingAndSingleKv.countsKnown, true);
    assert.deepEqual([failHeadingAndSingleKv.critical, failHeadingAndSingleKv.major, failHeadingAndSingleKv.minor], [0, 1, 1]);

    // 仅含 Markdown 标题与陈述句时三级不误计 -> countsKnown: false
    const failHeadingOnly = parseReviewVerdict(
      [
        `TG-REVIEW ${digestA} FAIL`,
        '## Critical 缺陷',
        'Minor 说明这是一段普通正文描述而非结构化条目。'
      ].join('\n'),
      digestA
    );
    assert.equal(failHeadingOnly.countsKnown, false);

    // FAIL 正文首行写“结论：当前未达到 0 Critical / 0 Major / 0 Minor”时绝不误判为 0/0/0，继续提取下文 [Critical]
    const failZeroGoalThenCritical = parseReviewVerdict(
      [
        `TG-REVIEW ${digestA} FAIL`,
        '结论：当前未达到 0 Critical / 0 Major / 0 Minor 清零标准',
        '- [Critical] [INTRODUCED] src/core/x.mjs:14 未校验边界空值'
      ].join('\n'),
      digestA
    );
    assert.equal(failZeroGoalThenCritical.countsKnown, true);
    assert.deepEqual([failZeroGoalThenCritical.critical, failZeroGoalThenCritical.major, failZeroGoalThenCritical.minor], [1, 0, 0]);
  });

  it('normalizeRepairObservation 规范化边界字段并脱敏', () => {
    const obs = normalizeRepairObservation({
      repairKind: 'BUILD',
      repairStage: 'phase_review',
      snapshotBefore: digestA,
      snapshotAfter: digestB,
      verdict: { critical: '2', major: -1, minor: 1.9, countsKnown: true },
      build: { failedCount: 3, totalCount: 10, cmdHash: 'cmd-1', narrowScreen: true },
      handoverReason: '泄漏 token=secret_abc123 导致失败',
      at: 1700000000000
    });
    assert.equal(obs.repairKind, 'build');
    assert.equal(obs.repairStage, 'phase_review');
    assert.equal(obs.verdict.critical, 2);
    assert.equal(obs.verdict.major, 0);
    assert.equal(obs.verdict.minor, 1);
    assert.equal(obs.build.failedCount, 3);
    assert.equal(obs.build.narrowScreen, true);
    assert.equal(obs.handoverReason.includes('secret_abc123'), false);
  });

  it('evaluateRepairStall 覆盖审查停滞、构测停滞（含 narrowScreen）、无效快照与 designReviewNote 截断', () => {
    // 1. 审查严格下降不触发停滞
    const improving = evaluateRepairStall([
      { repairKind: 'review', verdict: { critical: 2, major: 0, minor: 0, countsKnown: true } },
      { repairKind: 'review', verdict: { critical: 1, major: 5, minor: 3, countsKnown: true } }
    ]);
    assert.equal(improving.stalled, false);

    // 2. 审查严重度元组未严格下降 -> review_not_converging
    const stalledReview = evaluateRepairStall([
      { repairKind: 'review', verdict: { critical: 1, major: 2, minor: 0, countsKnown: true } },
      { repairKind: 'review', verdict: { critical: 1, major: 2, minor: 1, countsKnown: true } }
    ]);
    assert.equal(stalledReview.stalled, true);
    assert.equal(stalledReview.reasonCode, 'review_not_converging');
    assert.equal(stalledReview.streak, 2);

    // 3. 连续 protocolViolation -> review_not_converging
    const protoStall = evaluateRepairStall([
      { repairKind: 'review', verdict: { countsKnown: false, protocolViolation: true } },
      { repairKind: 'review', verdict: { countsKnown: false, protocolViolation: true } }
    ]);
    assert.equal(protoStall.stalled, true);
    assert.equal(protoStall.reasonCode, 'review_not_converging');

    // 4. countsKnown === false 且非 protocolViolation -> 保守不误判
    const unknownNoStall = evaluateRepairStall([
      { repairKind: 'review', verdict: { countsKnown: false, protocolViolation: false } },
      { repairKind: 'review', verdict: { countsKnown: false, protocolViolation: false } }
    ]);
    assert.equal(unknownNoStall.stalled, false);

    // 5. designReviewNote 截断：刚通过 --design-reviewed 解锁后不被旧历史立即再次触发
    const afterDesignUnlock = evaluateRepairStall(
      [
        { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true } },
        { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true } }
      ],
      {
        repairKind: 'review',
        currentObservation: {
          repairKind: 'review',
          verdict: { critical: 1, major: 1, minor: 0, countsKnown: true },
          designReviewNote: '已冻结状态机转移矩阵并收敛契约不变量'
        }
      }
    );
    assert.equal(afterDesignUnlock.stalled, false);

    // designReviewNote 之后仅有 1 轮新失败仍不误判；连续 2 轮不收敛才再次触发
    const oneAfterDesign = evaluateRepairStall([
      { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true }, designReviewNote: '重新收敛设计' },
      { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true } }
    ]);
    assert.equal(oneAfterDesign.stalled, false);

    const twoAfterDesign = evaluateRepairStall([
      { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true }, designReviewNote: '重新收敛设计' },
      { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true } },
      { repairKind: 'review', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true } }
    ]);
    assert.equal(twoAfterDesign.stalled, true);
    assert.equal(twoAfterDesign.reasonCode, 'review_not_converging');

    // 6. 构测停滞与 narrowScreen 防伪下降
    const buildProgress = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'h1', narrowScreen: false } },
        { repairKind: 'build', build: { failedCount: 2, totalCount: 20, cmdHash: 'h1', narrowScreen: false } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(buildProgress.stalled, false);

    const buildNarrowFakeProgress = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'h1', narrowScreen: false } },
        { repairKind: 'build', build: { failedCount: 1, totalCount: 2, cmdHash: 'h1', narrowScreen: true } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(buildNarrowFakeProgress.stalled, true);
    assert.equal(buildNarrowFakeProgress.reasonCode, 'build_not_converging');

    // 不同 cmdHash 不混算停滞
    const buildDiffCmd = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'h1' } },
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'h2' } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(buildDiffCmd.stalled, false);

    // 7. 无效快照停滞：单轮 snapshotBefore === snapshotAfter 与连续两轮同 64 位 sha256 snapshotBefore
    const snapSameRound = evaluateRepairStall([
      { repairKind: 'review', snapshotBefore: digestA, snapshotAfter: digestA }
    ]);
    assert.equal(snapSameRound.stalled, true);
    assert.equal(snapSameRound.reasonCode, 'snapshot_unchanged');

    const snapConsecutiveBefore = evaluateRepairStall(
      [{ repairKind: 'review', snapshotBefore: digestA, snapshotAfter: '' }],
      { currentObservation: { repairKind: 'review', snapshotBefore: digestA, snapshotAfter: '' } }
    );
    assert.equal(snapConsecutiveBefore.stalled, true);
    assert.equal(snapConsecutiveBefore.reasonCode, 'snapshot_unchanged');

    // 上一轮快照未变但紧接着新轮次产生了实质文件变更，不应被历史无效快照误伤
    const snapRecovered = evaluateRepairStall([
      { repairKind: 'review', snapshotBefore: digestA, snapshotAfter: digestA, verdict: { critical: 2, major: 0, minor: 0, countsKnown: true } },
      { repairKind: 'review', snapshotBefore: digestA, snapshotAfter: digestB, verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } }
    ]);
    assert.equal(snapRecovered.stalled, false);

    // 自定义 stallWindow = 3：仅 2 轮不收敛不误报，第 3 轮触发
    const win3Two = evaluateRepairStall(
      [
        { repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } },
        { repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } }
      ],
      { stallWindow: 3 }
    );
    assert.equal(win3Two.stalled, false);

    const win3Three = evaluateRepairStall(
      [
        { repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } },
        { repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } },
        { repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } }
      ],
      { stallWindow: 3 }
    );
    assert.equal(win3Three.stalled, true);
    assert.equal(win3Three.streak, 3);

    // build failedCount 未知时保守不误判
    const buildUnknown = evaluateRepairStall(
      [
        { repairKind: 'build', build: { cmdHash: 'h1' } },
        { repairKind: 'build', build: { cmdHash: 'h1' } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(buildUnknown.stalled, false);

    // narrowScreen 换了新 cmdHash 依然不得绕过停滞判定；切回全量 cmdHash 且失败数严格下降恢复收敛
    const narrowDiffCmdHash = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'full-cmd', narrowScreen: false } },
        { repairKind: 'build', build: { failedCount: 1, totalCount: 2, cmdHash: 'narrow-cmd', narrowScreen: true } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(narrowDiffCmdHash.stalled, true);
    assert.equal(narrowDiffCmdHash.reasonCode, 'build_not_converging');

    const backToFullConverged = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'full-cmd', narrowScreen: false } },
        { repairKind: 'build', build: { failedCount: 1, totalCount: 2, cmdHash: 'narrow-cmd', narrowScreen: true } },
        { repairKind: 'build', build: { failedCount: 2, totalCount: 20, cmdHash: 'full-cmd', narrowScreen: false } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(backToFullConverged.stalled, false);

    // 同 cmdHash 与空 cmdHash 下 full(5) -> narrow(1) -> full(2) 切回全量均正确收敛
    const sameHashFullNarrowFull = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, cmdHash: 'same-cmd', narrowScreen: false } },
        { repairKind: 'build', build: { failedCount: 1, totalCount: 2, cmdHash: 'same-cmd', narrowScreen: true } },
        { repairKind: 'build', build: { failedCount: 2, totalCount: 20, cmdHash: 'same-cmd', narrowScreen: false } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(sameHashFullNarrowFull.stalled, false);

    const emptyHashFullNarrowFull = evaluateRepairStall(
      [
        { repairKind: 'build', build: { failedCount: 5, totalCount: 20, narrowScreen: false } },
        { repairKind: 'build', build: { failedCount: 1, totalCount: 2, narrowScreen: true } },
        { repairKind: 'build', build: { failedCount: 2, totalCount: 20, narrowScreen: false } }
      ],
      { repairKind: 'build' }
    );
    assert.equal(emptyHashFullNarrowFull.stalled, false);

    // 乱序带 at 历史 + 缺 at 的 currentObservation：历史先按时间升序，无 at 的当前观测落在末尾
    const outOfOrderHistWithNoAtCurrent = evaluateRepairStall(
      [
        { repairKind: 'review', at: 2000, verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } },
        { repairKind: 'review', at: 1000, verdict: { critical: 2, major: 0, minor: 0, countsKnown: true } }
      ],
      {
        repairKind: 'review',
        currentObservation: { repairKind: 'review', verdict: { critical: 0, major: 2, minor: 0, countsKnown: true } }
      }
    );
    assert.equal(outOfOrderHistWithNoAtCurrent.stalled, false);

    // 畸形 verdict / at 类型防御（boolean / object / 空白字符串回退为 0）
    const malformedVerdictObs = normalizeRepairObservation({
      verdict: { critical: true, major: {}, minor: '   ', countsKnown: true },
      at: true
    });
    assert.deepEqual([malformedVerdictObs.verdict.critical, malformedVerdictObs.verdict.major, malformedVerdictObs.verdict.minor], [0, 0, 0]);
    assert.equal(malformedVerdictObs.at, 0);

    // --design-reviewed 解锁当轮零改动完结立即检出 snapshot_unchanged
    const designZeroChangeDone = evaluateRepairStall([
      { repairKind: 'review', snapshotBefore: digestA, snapshotAfter: digestA, designReviewNote: '重构状态机不变量' }
    ]);
    assert.equal(designZeroChangeDone.stalled, true);
    assert.equal(designZeroChangeDone.reasonCode, 'snapshot_unchanged');

    // 上轮 A->A 后工作树外部变动至新基线 B->'' 时，场景 3 不误报 snapshot_unchanged
    const externalBaselineMoved = evaluateRepairStall(
      [{ repairKind: 'review', snapshotBefore: digestA, snapshotAfter: digestA, verdict: { critical: 2, major: 0, minor: 0, countsKnown: true } }],
      { currentObservation: { repairKind: 'review', snapshotBefore: digestB, snapshotAfter: '', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } } }
    );
    assert.equal(externalBaselineMoved.stalled, false);

    // 乱序 at 时间戳自动稳定排序后再判定（2000ms 时 1/0/0 较 1000ms 时 2/0/0 严格下降 -> 未停滞）
    const outOfOrderImproving = evaluateRepairStall([
      { repairKind: 'review', at: 2000, verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } },
      { repairKind: 'review', at: 1000, verdict: { critical: 2, major: 0, minor: 0, countsKnown: true } }
    ]);
    assert.equal(outOfOrderImproving.stalled, false);

    // 畸形 failedCount（布尔/对象/纯空格）归一为 null，数组 currentObservation 安全忽略
    const badBuildObs = normalizeRepairObservation({
      repairKind: 'build',
      build: { failedCount: false, totalCount: '   ' }
    });
    assert.equal(badBuildObs.build.failedCount, null);
    assert.equal(badBuildObs.build.totalCount, null);
    assert.equal(normalizeRepairObservation({ build: { failedCount: {} } }).build.failedCount, null);

    const arrayCurrentIgnored = evaluateRepairStall(
      [{ repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } }],
      { currentObservation: [{ repairKind: 'review', verdict: { critical: 1, major: 0, minor: 0, countsKnown: true } }] }
    );
    assert.equal(arrayCurrentIgnored.stalled, false);
  });

  it('buildRepairDigest 与 formatRepairDigestLines 确定性聚合、脱敏、截断并附因果声明', () => {
    const fakeSk = ['sk', 'proj', 'abcdefghijklmnopqrstuvwx1234'].join('-');
    const fakeGhp = ['ghp', '1234567890abcdefghij12345'].join('_');
    const longReason = `修复配置加载异常导致密钥 ${fakeSk} 与 ${fakeGhp} 泄漏以及密码：mySuperSecret99 ` + '补充排查上下文'.repeat(25);
    const bp = {
      id: 'bp-1',
      phases: [
        {
          id: 'P1',
          stages: {
            build: {
              waves: [
                {
                  id: 'W1',
                  slices: [
                    { id: 'S1', title: '核心逻辑', status: 'in_review' },
                    { id: 'S2', title: '边界模块', status: 'in_progress' },
                    { id: 'S3', title: '已验收模块', status: 'accepted' },
                    { id: 'S4', title: '未开工模块', status: 'pending' },
                    { id: 'S5', title: '已跳过模块', status: 'skipped' },
                    { id: 'S6', title: '旧版已完成模块', status: 'completed' }
                  ]
                }
              ]
            }
          }
        }
      ],
      runtime: {
        attempts: [
          {
            attemptId: 'att-2',
            sliceId: 'S1',
            mode: 'repair',
            status: 'handed_back',
            memberName: 'eng-1',
            at: 1000,
            handoverReason: longReason
          },
          {
            attemptId: 'att-10',
            sliceId: 'S1',
            mode: 'repair',
            status: 'handed_back',
            memberName: 'eng-1',
            requestedAt: 1000,
            handoverReason: '第二轮仍存在状态机竞态'
          },
          {
            attemptId: 'att-aborted',
            sliceId: 'S1',
            mode: 'repair',
            status: 'aborted',
            memberName: 'eng-1',
            requestedAt: 3000,
            handoverReason: '已中止尝试不应进入摘要'
          },
          {
            attemptId: 'att-3',
            sliceId: 'S3',
            mode: 'repair',
            status: 'handed_back',
            memberName: 'eng-3',
            requestedAt: 1500,
            handoverReason: '历史返修一次后已验收'
          }
        ]
      }
    };

    const privateAuditsBySlice = {
      S1: {
        entries: [
          { attemptId: 'att-2', repairKind: 'review', repairStage: 'slice', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true } },
          { attemptId: 'att-10', repairKind: 'review', repairStage: 'slice', verdict: { critical: 1, major: 1, minor: 0, countsKnown: true }, at: 1000 },
          { attemptId: 'att-aborted', repairKind: 'review', repairStage: 'slice', verdict: { critical: 9, major: 0, minor: 0, countsKnown: true }, at: 3000 }
        ]
      }
    };

    const digest = buildRepairDigest(bp, { privateAuditsBySlice, maxSlices: 10, maxEntriesPerSlice: 5 });
    assert.equal(digest.causationNotice, REPAIR_CAUSATION_NOTICE);
    // 跳过 S4(pending)、S5(skipped)、S6(completed)，仅留 S1、S2、S3
    assert.deepEqual(digest.slices.map((s) => s.sliceId), ['S1', 'S2', 'S3']);
    assert.equal(digest.truncatedCount, 0);

    const cappedDigest = buildRepairDigest(bp, { privateAuditsBySlice, maxSlices: 2, maxEntriesPerSlice: 2 });
    assert.equal(cappedDigest.slices.length, 2);
    assert.equal(cappedDigest.truncatedCount, 1);

    const s1 = digest.slices[0];
    assert.equal(s1.sliceId, 'S1');
    // aborted 记录已从私密账本同步过滤，且同时间戳下 att-2 按数字序排在 att-10 之前
    assert.equal(s1.totalRepairs, 2);
    assert.deepEqual(s1.entries.map((e) => e.attemptId), ['att-2', 'att-10']);
    assert.equal(s1.entries[0].at, 1000);
    assert.equal(s1.stall.stalled, true);
    assert.equal(s1.stall.reasonCode, 'review_not_converging');

    const reasonText = s1.entries[0].handoverReason;
    assert.ok(Array.from(reasonText).length <= 100, `截断长度应 <=100，实际 ${Array.from(reasonText).length}`);
    assert.equal(reasonText.includes(fakeSk.slice(0, 12)), false);
    assert.equal(reasonText.includes(fakeGhp.slice(0, 10)), false);
    assert.equal(reasonText.includes('mySuperSecret99'), false);

    const lines = formatRepairDigestLines(digest);
    assert.ok(lines.length >= 4);
    assert.ok(lines[0].includes('返修排障摘要'));
    assert.ok(lines.some((l) => l.includes('review_not_converging')));
    assert.ok(lines[lines.length - 1].includes(REPAIR_CAUSATION_NOTICE));

    // 二轮加固边界：自带 status:'aborted' 私密条目过滤、audited.at===0 回落 att.requestedAt、重复/匿名 attemptId 与畸形孤儿切片 { X: [null] }
    const edgeBp = {
      id: 'bp-edge',
      phases: [
        {
          id: 'P1',
          stages: {
            build: {
              waves: [{ id: 'W1', slices: [{ id: 'S1', title: '测试切片', status: 'in_review' }] }]
            }
          }
        }
      ],
      runtime: {
        attempts: [
          { attemptId: 'dup-1', sliceId: 'S1', mode: 'repair', status: 'handed_back', requestedAt: 1000, handoverReason: '重复 ID 轮次 1' },
          { attemptId: 'dup-1', sliceId: 'S1', mode: 'repair', status: 'handed_back', requestedAt: 2000, handoverReason: '重复 ID 轮次 2' },
          { attemptId: '', sliceId: 'S1', mode: 'repair', status: 'handed_back', requestedAt: 3000, handoverReason: '匿名尝试' }
        ]
      }
    };
    const edgeDigest = buildRepairDigest(edgeBp, {
      privateAuditsBySlice: {
        S1: [
          { attemptId: 'dup-1', repairKind: 'review', at: 0, verdict: { critical: 2, major: 0, minor: 0, countsKnown: true } },
          { attemptId: 'priv-aborted', status: 'aborted', repairKind: 'review', at: 4000 },
          { repairKind: 'review', at: 3500, handoverReason: '匿名私密记录' }
        ],
        X: [null]
      },
      maxSlices: 10,
      maxEntriesPerSlice: 10
    });
    assert.deepEqual(edgeDigest.slices.map((s) => s.sliceId), ['S1'], '畸形孤儿切片 X:[null] 不应进入结果');
    assert.equal(edgeDigest.slices[0].totalRepairs, 4, '重复 attemptId 与匿名记录均不得被静默覆写，aborted 应被过滤');
    assert.equal(edgeDigest.slices[0].entries[0].at, 1000, 'audited.at === 0 不得吞掉有效的 att.requestedAt');
  });
});

describe('codegraph-query-v1', () => {
  it('源码严禁导入 Hook 模块且不含 emoji 与 BOM', () => {
    const src = readFileSync(join(REPO_ROOT, 'src', 'core', 'codegraph-query.mjs'), 'utf8');
    assert.equal(src.charCodeAt(0) === 0xfeff, false);
    assert.equal(/modules\/quota-guard|(?:src|\.\.)\/hooks\b/.test(src), false, 'codegraph-query 严禁导入任何 Hook 模块');
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, '严禁包含 emoji');
  });

  it('无索引时严格 Fail-Open，且 detectCrossSliceImplicitCoupling 返回空数组', () => {
    const emptyWs = createTempDir('tg-cg-empty-');
    try {
      const res = queryCodegraphDependencies(emptyWs, ['src/a.mjs']);
      assert.equal(res.available, false);
      assert.equal(res.reason, 'no_index');
      assert.equal(res.dbPath, '');
      assert.deepEqual(res.reverseDepsByFile, {});
      assert.deepEqual(res.indexedFiles, []);
      assert.deepEqual(res.freshFiles, []);
      assert.deepEqual(res.staleFiles, []);
      assert.equal(res.truncated, false);

      assert.deepEqual(detectCrossSliceImplicitCoupling({ phases: [] }, res), []);
    } finally {
      rmSync(emptyWs, { recursive: true, force: true });
    }
  });

  it('只读查询 1/2 跳反向依赖、barrel 穿透、文件修改触发 staleFiles 与 maxFanoutFiles 限流', () => {
    const ws = createTempDir('tg-cg-ws-');
    try {
      mkdirSync(join(ws, 'src', 'core'), { recursive: true });
      mkdirSync(join(ws, 'src', 'features'), { recursive: true });

      const fTarget = join(ws, 'src', 'core', 'base.mjs');
      const fBarrel = join(ws, 'src', 'core', 'index.mjs');
      const fDirect = join(ws, 'src', 'features', 'direct.mjs');
      const fHop2 = join(ws, 'src', 'features', 'hop2.mjs');
      const fBarrelConsumer = join(ws, 'src', 'features', 'consumer.mjs');

      writeFileSync(fTarget, 'export const base = 1;\n', 'utf8');
      writeFileSync(fBarrel, 'export { base } from "./base.mjs";\n', 'utf8');
      writeFileSync(fDirect, 'import { base } from "../core/base.mjs";\nexport const d = base;\n', 'utf8');
      writeFileSync(fHop2, 'import { d } from "./direct.mjs";\nexport const h = d;\n', 'utf8');
      writeFileSync(fBarrelConsumer, 'import { base } from "../core/index.mjs";\nexport const c = base;\n', 'utf8');

      const stTarget = statSync(fTarget);
      const stBarrel = statSync(fBarrel);
      const stDirect = statSync(fDirect);
      const stHop2 = statSync(fHop2);
      const stConsumer = statSync(fBarrelConsumer);

      // 混合使用秒级时间戳与毫秒级时间戳，以及 Windows 反斜杠与绝对路径，验证路径与时间戳兼容性
      createCodegraphFixture({
        workspaceDir: ws,
        files: [
          { path: 'src/core/base.mjs', size: stTarget.size, modified_at: Math.floor(stTarget.mtimeMs / 1000) },
          { path: 'src\\core\\index.mjs', size: stBarrel.size, modified_at: stBarrel.mtimeMs },
          { path: fDirect, size: stDirect.size, modified_at: stDirect.mtimeMs },
          { path: 'src/features/hop2.mjs', size: stHop2.size, modified_at: stHop2.mtimeMs },
          { path: 'src/features/consumer.mjs', size: stConsumer.size, modified_at: stConsumer.mtimeMs }
        ],
        nodes: [
          { id: 'n_base', file_path: 'src/core/base.mjs', name: 'base' },
          { id: 'n_barrel', file_path: 'src\\core\\index.mjs', name: 'index' },
          { id: 'n_direct', file_path: fDirect, name: 'd' },
          { id: 'n_hop2', file_path: 'src/features/hop2.mjs', name: 'h' },
          { id: 'n_consumer', file_path: 'src/features/consumer.mjs', name: 'c' }
        ],
        edges: [
          // 自环应被自动过滤
          { id: 'e_self', source: 'n_base', target: 'n_base', kind: 'references' },
          // 1 跳依赖：barrel 与 direct 均依赖 base
          { id: 'e_1', source: 'n_barrel', target: 'n_base', kind: 'imports' },
          { id: 'e_2', source: 'n_direct', target: 'n_base', kind: 'imports' },
          // 2 跳依赖：consumer 依赖 barrel；hop2 依赖 direct
          { id: 'e_3', source: 'n_consumer', target: 'n_barrel', kind: 'imports' },
          { id: 'e_4', source: 'n_hop2', target: 'n_direct', kind: 'calls' }
        ]
      });

      // maxHops = 1：仅展开 1 跳 + barrel（index.mjs）穿透到 consumer.mjs，不展开普通非 barrel 的 hop2.mjs
      const hop1 = queryCodegraphDependencies(ws, ['src/core/base.mjs'], { maxHops: 1 });
      assert.equal(hop1.available, true);
      assert.equal(hop1.reason, 'ok');
      assert.equal(hop1.truncated, false);
      assert.deepEqual(hop1.reverseDepsByFile['src/core/base.mjs'], [
        'src/core/index.mjs',
        'src/features/consumer.mjs',
        'src/features/direct.mjs'
      ]);
      assert.equal(hop1.staleFiles.length, 0);
      assert.ok(hop1.freshFiles.includes('src/core/base.mjs'));
      assert.ok(hop1.freshFiles.includes('src/features/consumer.mjs'));

      // maxHops = 2：完整展开全部 2 跳反向依赖（含 hop2.mjs），且纯 JSON 可序列化
      const hop2 = queryCodegraphDependencies(ws, ['src/core/base.mjs'], { maxHops: 2 });
      assert.deepEqual(JSON.parse(JSON.stringify(hop2)), hop2);
      assert.deepEqual(hop2.reverseDepsByFile['src/core/base.mjs'], [
        'src/core/index.mjs',
        'src/features/consumer.mjs',
        'src/features/direct.mjs',
        'src/features/hop2.mjs'
      ]);

      // maxFanoutFiles 限流置 truncated = true
      const capped = queryCodegraphDependencies(ws, ['src/core/base.mjs'], { maxHops: 2, maxFanoutFiles: 2 });
      assert.equal(capped.available, true);
      assert.equal(capped.truncated, true);
      assert.equal(capped.reverseDepsByFile['src/core/base.mjs'].length, 2);

      // 修改目标文件内容并拨动 mtime 后，该文件进入 staleFiles
      writeFileSync(fTarget, 'export const base = 1;\nexport const extra = 2;\n', 'utf8');
      const futureSec = Math.floor((Date.now() + 60_000) / 1000);
      utimesSync(fTarget, futureSec, futureSec);

      const afterModify = queryCodegraphDependencies(ws, ['src/core/base.mjs', 'src/unindexed.mjs'], { maxHops: 1 });
      assert.ok(afterModify.staleFiles.includes('src/core/base.mjs'));
      assert.ok(afterModify.staleFiles.includes('src/unindexed.mjs'));
      assert.equal(afterModify.freshFiles.includes('src/core/base.mjs'), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('损坏数据库严格 Fail-Open 不抛异常', () => {
    const ws = createTempDir('tg-cg-corrupt-');
    try {
      const cgDir = join(ws, '.codegraph');
      mkdirSync(cgDir, { recursive: true });
      // 写入合法 SQLite 魔数但缺少 files/nodes/edges 表的空数据库
      const db = new DatabaseSync(join(cgDir, 'codegraph.db'));
      db.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY);');
      db.close();

      const res = queryCodegraphDependencies(ws, ['src/a.mjs']);
      assert.equal(res.available, false);
      assert.ok(res.reason.length > 0);
      assert.deepEqual(res.reverseDepsByFile, {});
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('覆盖空表/空目标、文件删除、size=NULL 空文件、超 2s mtime、符号链接越界、兄弟前缀目录越界与 Windows 混合大小写路径', () => {
    const ws = createTempDir('tg-cg-edge-');
    const outsideDir = createTempDir('tg-cg-outside-');
    const siblingPrefixDir = `${ws}-2`;
    mkdirSync(siblingPrefixDir, { recursive: true });
    try {
      mkdirSync(join(ws, 'src'), { recursive: true });
      const fEmptyNullSize = join(ws, 'src', 'zero.mjs');
      const fDeleted = join(ws, 'src', 'deleted.mjs');
      const fStaleMtime = join(ws, 'src', 'mtime.mjs');
      const fMixedCase = join(ws, 'src', 'MixedCase.mjs');
      const fOutside = join(outsideDir, 'escape.mjs');
      const fSibling = join(siblingPrefixDir, 'sib.mjs');

      writeFileSync(fEmptyNullSize, '', 'utf8');
      writeFileSync(fDeleted, 'export const gone = 1;\n', 'utf8');
      writeFileSync(fStaleMtime, 'export const t = 1;\n', 'utf8');
      writeFileSync(fMixedCase, 'export const m = 1;\n', 'utf8');
      writeFileSync(fOutside, 'export const out = 1;\n', 'utf8');
      writeFileSync(fSibling, 'export const sib = 1;\n', 'utf8');

      // 使用目录联接（Windows 无需管理员权限）或 POSIX 目录软链构造越出 projectRoot（含兄弟前缀 <ws>-2）的路径
      const linkDir = join(ws, 'src', 'linked');
      symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const linkedFile = join(linkDir, 'escape.mjs');
      const stLinked = statSync(linkedFile);

      const sibLinkDir = join(ws, 'src', 'siblink');
      symlinkSync(siblingPrefixDir, sibLinkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const sibLinkedFile = join(sibLinkDir, 'sib.mjs');
      const stSibLinked = statSync(sibLinkedFile);

      const stZero = statSync(fEmptyNullSize);
      const stDel = statSync(fDeleted);
      const stMtime = statSync(fStaleMtime);
      const stMixed = statSync(fMixedCase);

      createCodegraphFixture({
        workspaceDir: ws,
        files: [
          { path: 'src/zero.mjs', size: null, modified_at: stZero.mtimeMs },
          { path: 'src/deleted.mjs', size: stDel.size, modified_at: stDel.mtimeMs },
          { path: 'src/mtime.mjs', size: stMtime.size, modified_at: stMtime.mtimeMs - 5000 },
          { path: 'src/MixedCase.mjs', size: stMixed.size, modified_at: stMixed.mtimeMs },
          { path: 'src/linked/escape.mjs', size: stLinked.size, modified_at: stLinked.mtimeMs },
          { path: 'src/siblink/sib.mjs', size: stSibLinked.size, modified_at: stSibLinked.mtimeMs }
        ],
        nodes: [],
        edges: []
      });

      // 删除磁盘文件触发 staleFiles
      unlinkSync(fDeleted);

      // 空 targetFiles 与空 nodes/edges 表正常可用
      const emptyTargets = queryCodegraphDependencies(ws, []);
      assert.equal(emptyTargets.available, true);
      assert.deepEqual(emptyTargets.reverseDepsByFile, {});
      assert.deepEqual(emptyTargets.freshFiles, []);
      assert.deepEqual(emptyTargets.staleFiles, []);

      // 核验全部边界文件的新鲜度判定
      const queryPaths = [
        'src/zero.mjs',
        'src/deleted.mjs',
        'src/mtime.mjs',
        process.platform === 'win32' ? 'src/mixedcase.mjs' : 'src/MixedCase.mjs',
        'src/linked/escape.mjs',
        'src/siblink/sib.mjs'
      ];
      const edgeRes = queryCodegraphDependencies(ws, queryPaths);
      assert.equal(edgeRes.available, true);
      assert.ok(edgeRes.staleFiles.includes('src/zero.mjs'), 'files.size=NULL 的 0 字节文件必须判为 stale');
      assert.ok(edgeRes.staleFiles.includes('src/deleted.mjs'), '磁盘已删除文件必须判为 stale');
      assert.ok(edgeRes.staleFiles.includes('src/mtime.mjs'), 'mtime 偏差超过 2000ms 必须判为 stale');
      assert.ok(edgeRes.staleFiles.includes('src/linked/escape.mjs'), '经符号链接/联接越出工作区的文件必须判为 stale');
      assert.ok(edgeRes.staleFiles.includes('src/siblink/sib.mjs'), '指向兄弟前缀目录 <ws>-2 的联接必须判为 stale');
      assert.ok(edgeRes.freshFiles.includes('src/MixedCase.mjs'), '正常文件（含 Windows 大小写兼容）应判为 fresh');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(siblingPrefixDir, { recursive: true, force: true });
    }
  });

  it('detectCrossSliceImplicitCoupling 精准识别未声明依赖的跨切片耦合，放行已通过 dependsOn/requires/contract 声明的切片', () => {
    const bp = {
      id: 'bp-cg',
      phases: [
        {
          id: 'P1',
          requires: [],
          stages: {
            build: {
              waves: [
                {
                  id: 'W0',
                  slices: [
                    {
                      id: 'S1',
                      kind: 'freeze',
                      writeScopes: ['src/core/**'],
                      producesContracts: ['core-v1'],
                      dependsOn: [],
                      requires: []
                    }
                  ]
                },
                {
                  id: 'W1',
                  slices: [
                    {
                      id: 'S2',
                      kind: 'implementation',
                      writeScopes: ['src/feature-declared/**'],
                      dependsOn: [],
                      requires: ['contract:core-v1']
                    },
                    {
                      id: 'S3',
                      kind: 'implementation',
                      writeScopes: ['src/feature-implicit/**'],
                      dependsOn: [],
                      requires: []
                    },
                    {
                      id: 'S4',
                      kind: 'implementation',
                      writeScopes: ['src/feature-transitive/**'],
                      dependsOn: ['S2'],
                      requires: []
                    }
                  ]
                }
              ]
            }
          }
        }
      ]
    };

    const depGraph = {
      available: true,
      reverseDepsByFile: {
        'src/core/api.mjs': [
          'src/core/internal.mjs',
          'src/feature-declared/use.mjs',
          'src/feature-implicit/sneaky.mjs',
          'src/feature-transitive/indirect.mjs'
        ]
      }
    };

    const warnings = detectCrossSliceImplicitCoupling(bp, depGraph);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].fromSliceId, 'S3');
    assert.equal(warnings[0].toSliceId, 'S1');
    assert.deepEqual(warnings[0].toContracts, ['core-v1']);
    assert.deepEqual(warnings[0].edges, [
      { consumerFile: 'src/feature-implicit/sneaky.mjs', targetFile: 'src/core/api.mjs' }
    ]);
    assert.ok(warnings[0].suggestion.includes('contract:core-v1'));
    assert.ok(warnings[0].message.includes('S3'));
    assert.ok(warnings[0].message.includes('S1'));

    // 跨阶段声明 landed:P1 的切片不应误报隐式耦合，未声明 landed:P1 的跨阶段切片应报预警
    const multiPhaseBp = {
      id: 'bp-multi',
      phases: [
        {
          id: 'P1',
          requires: [],
          stages: {
            build: {
              waves: [{ id: 'W1', slices: [{ id: 'P1-S1', writeScopes: ['src/core/**'], dependsOn: [], requires: [] }] }]
            }
          }
        },
        {
          id: 'P2',
          requires: ['landed:P1'],
          stages: {
            build: {
              waves: [{ id: 'W1', slices: [{ id: 'P2-S1', kind: 'implementation', writeScopes: ['src/p2/**'], dependsOn: [], requires: [] }] }]
            }
          }
        },
        {
          id: 'P3',
          requires: [],
          stages: {
            build: {
              waves: [{ id: 'W1', slices: [{ id: 'P3-S1', kind: 'implementation', writeScopes: ['src/p3/**'], dependsOn: [], requires: [] }] }]
            }
          }
        }
      ]
    };
    const multiWarnings = detectCrossSliceImplicitCoupling(multiPhaseBp, {
      available: true,
      reverseDepsByFile: {
        'src/core/shared.mjs': ['src/p2/ok.mjs', 'src/p3/missed.mjs']
      }
    });
    assert.equal(multiWarnings.length, 1);
    assert.equal(multiWarnings[0].fromSliceId, 'P3-S1');
    assert.equal(multiWarnings[0].toSliceId, 'P1-S1');

    // 单向非对称 writeScopes 匹配：{a,b} / [12] 生效，且具体路径 src/pages/[id].tsx 绝不误匹配 *.css
    const globBp = {
      id: 'bp-glob',
      phases: [
        {
          id: 'P1',
          requires: [],
          stages: {
            build: {
              waves: [
                {
                  id: 'W1',
                  slices: [
                    { id: 'S-CSS', writeScopes: ['src/pages/*.css'], dependsOn: [], requires: [] },
                    { id: 'S-TS', writeScopes: ['src/core/*.{ts,tsx}'], dependsOn: [], requires: [] },
                    { id: 'S-STEP', writeScopes: ['src/steps/step-[12].mjs'], dependsOn: [], requires: [] },
                    { id: 'S-PAGE', writeScopes: ['src/pages/[id].tsx'], dependsOn: [], requires: [] }
                  ]
                }
              ]
            }
          }
        }
      ]
    };
    const globWarnings = detectCrossSliceImplicitCoupling(globBp, {
      available: true,
      reverseDepsByFile: {
        'src/core/api.tsx': ['src/steps/step-1.mjs', 'src/steps/step-3.mjs', 'src/pages/[id].tsx']
      }
    });
    // S-STEP(step-1.mjs) 与 S-PAGE([id].tsx) 命中，S-CSS(*.css) 绝不因 [id].tsx 含方括号而误匹配
    assert.deepEqual(
      globWarnings.map((w) => `${w.fromSliceId}->${w.toSliceId}`),
      ['S-PAGE->S-TS', 'S-STEP->S-TS']
    );

    // 零正则 DP glob 边界：POSIX 首字符 ]、花括号内嵌方括号、嵌套花括号、未闭合括号、正则元字符与多 * 防 ReDoS
    const advBp = {
      id: 'bp-adv-glob',
      phases: [
        {
          id: 'P1',
          requires: [],
          stages: {
            build: {
              waves: [
                {
                  id: 'W1',
                  slices: [
                    { id: 'S-CORE', writeScopes: ['src/core/api.mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BR1', writeScopes: ['p1/[]a].mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BR2', writeScopes: ['p2/[!]a].mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BR3', writeScopes: ['p3/[^]a].mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BR4', writeScopes: ['p4/[]].mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BR5', writeScopes: ['p5/[!]].mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BC1', writeScopes: ['p6/{[a,b],c}.mjs'], dependsOn: [], requires: [] },
                    { id: 'S-BC2', writeScopes: ['p7/{a[}]b,c}.mjs'], dependsOn: [], requires: [] },
                    { id: 'S-NEST', writeScopes: ['p8/{x,{y,z}}.mjs'], dependsOn: [], requires: [] },
                    { id: 'S-UNCL', writeScopes: ['p9/{unclosed.mjs', 'p9/[open.mjs'], dependsOn: [], requires: [] },
                    { id: 'S-META', writeScopes: ['p10/a+(b)$c.mjs'], dependsOn: [], requires: [] },
                    { id: 'S-REDOS', writeScopes: ['p11/*a*a*a*a*a*a*a*a*x.mjs'], dependsOn: [], requires: [] }
                  ]
                }
              ]
            }
          }
        }
      ]
    };

    const t0 = Date.now();
    const advWarnings = detectCrossSliceImplicitCoupling(advBp, {
      available: true,
      reverseDepsByFile: {
        'src/core/api.mjs': [
          'p1/].mjs', 'p1/a.mjs', 'p1/b.mjs',
          'p2/].mjs', 'p2/a.mjs', 'p2/b.mjs',
          'p3/].mjs', 'p3/a.mjs', 'p3/b.mjs',
          'p4/].mjs', 'p4/x.mjs',
          'p5/].mjs', 'p5/x.mjs',
          'p6/,.mjs', 'p6/c.mjs', 'p6/z.mjs',
          'p7/a}b.mjs', 'p7/c.mjs', 'p7/axb.mjs',
          'p8/z.mjs', 'p8/w.mjs',
          'p9/{unclosed.mjs', 'p9/[open.mjs',
          'p10/a+(b)$c.mjs',
          `p11/${'a'.repeat(30)}.mjs`
        ]
      }
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, `多 * 防 ReDoS 应瞬时完成，实际耗时 ${elapsedMs}ms`);

    const byFrom = new Map(advWarnings.map((w) => [w.fromSliceId, w.edges.map((e) => e.consumerFile)]));
    assert.deepEqual(byFrom.get('S-BR1'), ['p1/].mjs', 'p1/a.mjs']);
    assert.deepEqual(byFrom.get('S-BR2'), ['p2/b.mjs']);
    assert.deepEqual(byFrom.get('S-BR3'), ['p3/b.mjs']);
    assert.deepEqual(byFrom.get('S-BR4'), ['p4/].mjs']);
    assert.deepEqual(byFrom.get('S-BR5'), ['p5/x.mjs']);
    assert.deepEqual(byFrom.get('S-BC1'), ['p6/,.mjs', 'p6/c.mjs']);
    assert.deepEqual(byFrom.get('S-BC2'), ['p7/a}b.mjs', 'p7/c.mjs']);
    assert.deepEqual(byFrom.get('S-NEST'), ['p8/z.mjs']);
    assert.deepEqual(byFrom.get('S-UNCL'), ['p9/[open.mjs', 'p9/{unclosed.mjs']);
    assert.deepEqual(byFrom.get('S-META'), ['p10/a+(b)$c.mjs']);
    assert.equal(byFrom.has('S-REDOS'), false, '不匹配的 30 个 a 不应命中 *x.mjs');
  });
});
