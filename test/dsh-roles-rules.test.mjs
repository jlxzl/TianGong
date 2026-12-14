/**
 * DSH 角色配表与常驻规则映射单元测试
 * - 角色：七个角色都有结果、别名可解析、没有模型时明确降级、只有一个模型也能全角色执行
 * - 规则映射：AG 的九节规则逐节有 DSH 处置，AG/Google 专属节被显式标注为排除
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { DSH_ROLE_TABLE, listRoles, resolveRole } from '../src/hosts/dsh/roles.mjs';
import { RESIDENT_RULES } from '../src/hosts/dsh/content/resident-rules.mjs';
import { AG_RULE_SECTION_MAP } from '../src/hosts/dsh/content/rules-map.mjs';

test('角色配表：七个角色齐全，别名与未知角色都有明确结果', () => {
  assert.equal(DSH_ROLE_TABLE.length, 7);
  const ids = DSH_ROLE_TABLE.map((role) => role.id);
  assert.deepEqual(ids, ['main', 'review', 'visual', 'implementer', 'fixer', 'monitor', 'research']);

  const main = resolveRole('main', { modelSelection: { provider: 'deepseek', model: 'deepseek-chat' } });
  assert.equal(main.found, true);
  assert.equal(main.model.provider, 'deepseek');
  assert.equal(main.modelKind, 'standard');
  assert.equal(main.degraded, false);

  const alias = resolveRole('auditor', { modelSelection: { provider: 'deepseek', model: 'deepseek-chat' } });
  assert.equal(alias.roleId, 'review', '别名应解析到审查角色');

  const unknown = resolveRole('nope', {});
  assert.equal(unknown.found, false);
  assert.match(unknown.reason, /未知角色/);
});

test('角色配表：没有可用模型时全部降级但不阻塞，只有一个模型时也能全部执行', () => {
  const noModel = listRoles({});
  assert.equal(noModel.length, 7);
  for (const role of noModel) {
    assert.equal(role.found, true);
    assert.equal(role.degraded, true, `${role.roleId} 应标注降级`);
    assert.equal(role.model, null);
    assert.ok(role.note.includes('无法分流'));
  }

  const single = listRoles({ modelSelection: { provider: 'deepseek', model: 'deepseek-flash' } });
  for (const role of single) {
    assert.equal(role.degraded, false);
    assert.equal(role.model.model, 'deepseek-flash');
    assert.equal(role.modelKind, 'lightweight');
  }
});

test('规则映射：AG 九节都有 DSH 处置，且 AG/Google 专属节显式排除', () => {
  assert.equal(AG_RULE_SECTION_MAP.length, 9);
  for (const section of AG_RULE_SECTION_MAP) {
    assert.ok(section.index >= 1 && section.index <= 9);
    assert.ok(section.title && section.title.length > 0);
    assert.ok(['resident', 'onDemand', 'excluded'].includes(section.disposition), `${section.index} 处置不合法`);
    if (section.disposition === 'excluded') {
      assert.ok(section.reason && section.reason.length > 0, '排除项必须写理由');
    }
    if (section.disposition === 'resident' || section.disposition === 'onDemand') {
      assert.ok(section.dshSection && section.dshSection.length > 0, '保留项必须写落入的 DSH 段');
    }
  }
  const excluded = AG_RULE_SECTION_MAP.filter((section) => section.disposition === 'excluded').map((section) => section.index);
  assert.deepEqual(excluded, [4, 6], 'AG 配额池与 Google Flow 两节是唯一整节排除');
  const resident = AG_RULE_SECTION_MAP.filter((section) => section.disposition === 'resident');
  assert.ok(resident.length > 0);
  assert.ok(RESIDENT_RULES.alwaysOn.length > 0);
});
