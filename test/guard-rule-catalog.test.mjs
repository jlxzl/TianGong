import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GUARD_RULE_CATALOG,
  RULE_LABELS,
  getGuardRuleCatalogMap,
  getGuardRuleLabel,
  getGuardRuleMeta,
  listBlockingGuardRules
} from '../src/core/guard-rule-catalog.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VALID_SURFACES = new Set(['PreToolUse', 'Stop', 'PreInvocation', 'Sidecar', 'CLI']);

function stripJsComments(source) {
  return String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('guard-rule-catalog 源码保持 100% 纯 JS（无 BOM、零 node:/require/第三方依赖、零危险 DOM 原语、零 emoji）', () => {
  const absPath = join(REPO_ROOT, 'src', 'core', 'guard-rule-catalog.mjs');
  const rawBytes = readFileSync(absPath);
  const hasBom = rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf;
  assert.equal(hasBom, false, 'guard-rule-catalog.mjs 不得包含 UTF-8 BOM');

  const src = rawBytes.toString('utf8');
  const codeOnly = stripJsComments(src);

  assert.equal(/node:/i.test(codeOnly), false, '严禁包含 node: 导入或引用');
  assert.equal(/\brequire\s*\(/.test(codeOnly), false, '严禁调用 require(');
  assert.equal(/\bimport\s+[\s\S]*?\bfrom\b|\bimport\s*\(|\bimport\s*['"]/.test(codeOnly), false, '应保持零外部与零模块导入');
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, '严禁包含危险 DOM 写入原语');
  assert.equal(/\p{Extended_Pictographic}/u.test(src), false, '严禁包含 emoji');
});

test('GUARD_RULE_CATALOG 结构完备、无重复 ID 且与 RULE_LABELS 1:1 对齐冻结', () => {
  assert.equal(Object.isFrozen(GUARD_RULE_CATALOG), true);
  assert.equal(Object.isFrozen(RULE_LABELS), true);
  assert.equal(Object.isFrozen(listBlockingGuardRules()), true);
  assert.ok(GUARD_RULE_CATALOG.length >= 50, `规则数量异常偏低：${GUARD_RULE_CATALOG.length}`);

  const seenIds = new Set();
  const expectedLabels = {};
  for (const item of GUARD_RULE_CATALOG) {
    assert.equal(Object.isFrozen(item), true, `规则条目 ${item.id} 必须冻结`);
    assert.equal(typeof item.id, 'string');
    assert.ok(item.id.trim().length > 0, '规则 id 不能为空');
    assert.equal(seenIds.has(item.id), false, `发现重复规则 id：${item.id}`);
    seenIds.add(item.id);

    assert.equal(typeof item.label, 'string');
    assert.ok(item.label.trim().length > 0, `规则 ${item.id} label 不能为空`);
    assert.equal(typeof item.surface, 'string');
    assert.ok(VALID_SURFACES.has(item.surface), `规则 ${item.id} surface 非法：${item.surface}`);
    assert.equal(typeof item.blocking, 'boolean', `规则 ${item.id} blocking 必须为布尔值`);

    expectedLabels[item.id] = item.label;
  }

  assert.deepEqual(RULE_LABELS, expectedLabels, 'RULE_LABELS 必须与 GUARD_RULE_CATALOG 1:1 严格对齐');
  assert.deepEqual(
    listBlockingGuardRules().map((r) => r.id),
    GUARD_RULE_CATALOG.filter((r) => r.blocking).map((r) => r.id),
    'listBlockingGuardRules 必须与目录中 blocking === true 条目完全一致'
  );
});

test('查询辅助函数正常与异常入参均 Fail-Open 且返回隔离拷贝', () => {
  assert.equal(getGuardRuleMeta('block_3p_model_switch')?.label, '禁切 3P 池');
  assert.equal(getGuardRuleMeta('  block_3p_model_switch  ')?.id, 'block_3p_model_switch');
  assert.equal(getGuardRuleMeta('non_existent_rule'), null);
  assert.equal(getGuardRuleMeta(''), null);
  assert.equal(getGuardRuleMeta('   '), null);
  assert.equal(getGuardRuleMeta(null), null);
  assert.equal(getGuardRuleMeta(undefined), null);
  assert.equal(getGuardRuleMeta(123), null);
  assert.equal(getGuardRuleMeta({ id: 'block_3p_model_switch' }), null);

  assert.equal(getGuardRuleLabel('repo_hygiene_before_commit'), '提交前仓库卫生防泄露门禁');
  assert.equal(getGuardRuleLabel('  repo_hygiene_before_commit  '), '提交前仓库卫生防泄露门禁');
  assert.equal(getGuardRuleLabel('custom_unknown_rule'), 'custom_unknown_rule');
  assert.equal(getGuardRuleLabel(''), '');
  assert.equal(getGuardRuleLabel('   '), '');
  assert.equal(getGuardRuleLabel(null), '');
  assert.equal(getGuardRuleLabel(undefined), '');
  assert.equal(getGuardRuleLabel(42), '42');

  const mapA = getGuardRuleCatalogMap();
  const mapB = getGuardRuleCatalogMap();
  assert.ok(mapA instanceof Map);
  assert.notEqual(mapA, mapB);
  assert.equal(mapA.size, GUARD_RULE_CATALOG.length);
  mapA.delete('block_3p_model_switch');
  mapA.set('injected_fake_rule', { id: 'injected_fake_rule', label: '伪造', surface: 'CLI', blocking: false });
  assert.ok(getGuardRuleMeta('block_3p_model_switch'), '修改外部 Map 拷贝不得污染内部索引');
  assert.equal(getGuardRuleMeta('injected_fake_rule'), null);
});

test('src/ui/app.ts 单源收敛：导入 ../core/guard-rule-catalog.mjs 且不再定义本地手工 RULE_LABELS', () => {
  const uiAppPath = join(REPO_ROOT, 'src', 'ui', 'app.ts');
  const uiAppSrc = readFileSync(uiAppPath, 'utf8');

  assert.match(
    uiAppSrc,
    /import\s*\{[^}]*\bRULE_LABELS\b[^}]*\}\s*from\s*['"]\.\.\/core\/guard-rule-catalog\.mjs['"]\s*;/,
    'src/ui/app.ts 必须从 ../core/guard-rule-catalog.mjs 导入 RULE_LABELS'
  );
  assert.equal(
    /\bconst\s+RULE_LABELS(?:\s*:\s*[^=]+)?\s*=\s*\{/.test(uiAppSrc),
    false,
    'src/ui/app.ts 不得再保留本地手工 const RULE_LABELS = { 定义'
  );
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(uiAppSrc), false, 'src/ui/app.ts 严禁出现危险 DOM 写入原语');
  assert.equal(/\p{Extended_Pictographic}/u.test(uiAppSrc), false, 'src/ui/app.ts 严禁包含 emoji');
});
