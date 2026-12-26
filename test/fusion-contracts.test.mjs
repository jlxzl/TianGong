import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
  'daily_review_before_commit',
  'repo_hygiene_before_commit',
  'stop_require_daily_review',
  'stop_require_live_verification',
  'swarm_plan_drift_remind',
  'task_board_compaction_inject',
  'stop_task_board_unchecked',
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

const VALID_SURFACES = new Set(['PreToolUse', 'Stop', 'PreInvocation', 'Sidecar', 'CLI']);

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

  it('完整覆盖全部核心规则键、新增轻量任务板规则与 Hook 规则', () => {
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
      assert.ok(Object.hasOwn(RULE_LABELS, key), `缺少核心 RULE_LABELS 键：${key}`);
      assert.ok(getGuardRuleMeta(key), `getGuardRuleMeta 缺少键：${key}`);
    }

    for (const extraRule of [
      'block_3p_dispatch',
      'block_3p_workflow',
      'gateway_model_unbound',
      'enforce_workflow_model',
      'override_workflow_model',
      'cold_start_model_switch',
      'cold_start_idle_terminate',
      'test_receipt_reuse_state_a',
      'test_receipt_reuse_state_b',
      'test_receipt_reuse_state_c',
      'test_craft_daily_full_guard'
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
    assert.ok(blocking.length > 10);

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
