/**
 * 天工 DSH 随包技能与常驻协议单元测试
 * - 覆盖：9 个技能齐备、kebab 命名、路由描述非空且不过长、正文体积与标题形态、
 *   技能正文与常驻规则不含宿主专有机制与已剔除能力的禁用词、
 *   常驻段与按需段行数上限、registerSkills 注册数量与 disposer 可调用、缺少 skills 服务时 Fail-Open
 * - 纯内存执行，不读写本机真实 ~/.tiangong 与 ~/.dsh
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { DSH_SKILLS } from '../src/hosts/dsh/content/skills.mjs';
import { RESIDENT_RULES } from '../src/hosts/dsh/content/resident-rules.mjs';
import { registerSkills, resolveSkillsService } from '../src/hosts/dsh/skills.mjs';

const EXPECTED_NAMES = [
  'evolve',
  'handoff',
  'pause',
  'resume',
  'relay',
  'review',
  'sculta-3d',
  'swarm-playbook',
  'ui-craft'
];

// 这些词属于其他宿主专有机制或已剔除的能力，DSH 版正文不允许出现
const FORBIDDEN_TERMS = [
  'antigravity',
  'gemini',
  'google flow',
  'flow-image',
  'cdp',
  'conversation://',
  'run_command',
  'edit_file',
  'write_file',
  'invoke_subagent',
  'mcp__tiangong'
];

const MAX_ALWAYS_ON_LINES = 45;
const MAX_ON_DEMAND_LINES = 30;
const MAX_DESCRIPTION_CHARS = 120;
const MIN_CONTENT_CHARS = 800;

function createFakeRuntime() {
  const records = [];
  return {
    records,
    logger: {
      log(kind, payload) {
        records.push({ kind, payload });
      }
    }
  };
}

test('随包技能：9 个技能齐全、kebab 命名、描述与正文达标', () => {
  assert.equal(DSH_SKILLS.length, 9, '必须交付 9 个技能');
  const names = DSH_SKILLS.map((skill) => skill.name);
  assert.equal(new Set(names).size, names.length, '技能名不得重复');
  assert.deepEqual([...names].sort(), [...EXPECTED_NAMES].sort(), '技能名单必须与交付清单一致');

  for (const skill of DSH_SKILLS) {
    assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${skill.name} 必须为 kebab-case`);
    assert.equal(typeof skill.description, 'string', `${skill.name} 缺少 description`);
    assert.ok(skill.description.trim().length > 0, `${skill.name} 的 description 不能为空`);
    assert.ok(
      skill.description.length <= MAX_DESCRIPTION_CHARS,
      `${skill.name} 的 description 有 ${skill.description.length} 字，超过 ${MAX_DESCRIPTION_CHARS} 字上限`
    );
    assert.equal(typeof skill.content, 'string', `${skill.name} 缺少 content`);
    assert.ok(
      skill.content.length > MIN_CONTENT_CHARS,
      `${skill.name} 的正文只有 ${skill.content.length} 字符，应多于 ${MIN_CONTENT_CHARS}`
    );
    assert.match(skill.content, /^# /, `${skill.name} 的正文应以一级标题开头`);
    assert.ok(!/\uFEFF/.test(skill.content), `${skill.name} 的正文不得包含 BOM`);
  }
});

test('技能正文与常驻规则：不含其他宿主专有机制与已剔除能力的禁用词', () => {
  const targets = [
    ...DSH_SKILLS.map((skill) => ({ label: `skills/${skill.name}`, text: `${skill.description}\n${skill.content}` })),
    { label: 'resident-rules/alwaysOn', text: RESIDENT_RULES.alwaysOn },
    ...RESIDENT_RULES.onDemand.map((item) => ({ label: `resident-rules/${item.id}`, text: `${item.title}\n${item.text}` }))
  ];

  for (const { label, text } of targets) {
    assert.ok(!/\uFEFF/.test(text), `${label} 不得包含 BOM`);
    const lower = text.toLowerCase();
    for (const term of FORBIDDEN_TERMS) {
      assert.ok(!lower.includes(term), `${label} 不应包含禁用词 ${term}`);
    }
  }
});

test('常驻协议：alwaysOn 行数与覆盖主题达标', () => {
  assert.equal(typeof RESIDENT_RULES.alwaysOn, 'string');
  const lines = RESIDENT_RULES.alwaysOn.split('\n');
  assert.ok(
    lines.length <= MAX_ALWAYS_ON_LINES,
    `alwaysOn 有 ${lines.length} 行，超过 ${MAX_ALWAYS_ON_LINES} 行上限`
  );
  assert.match(RESIDENT_RULES.alwaysOn, /^# /, 'alwaysOn 应以一级标题开头');

  for (const keyword of ['memory_save', 'memory_update', 'memory_forget', 'dev_server_list', 'BLOCKED', 'git status']) {
    assert.ok(RESIDENT_RULES.alwaysOn.includes(keyword), `alwaysOn 应覆盖 ${keyword}`);
  }
  assert.ok(!RESIDENT_RULES.alwaysOn.includes('Antigravity'), '常驻段不得依赖其他客户端');
});

test('按需协议：段落 id 唯一、字段齐备且每段不超过 30 行', () => {
  assert.ok(Array.isArray(RESIDENT_RULES.onDemand), 'onDemand 必须是数组');
  assert.ok(RESIDENT_RULES.onDemand.length >= 5, '按需段落至少覆盖 5 个主题');

  const ids = RESIDENT_RULES.onDemand.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, '按需段落 id 不得重复');

  for (const item of RESIDENT_RULES.onDemand) {
    assert.equal(typeof item.id, 'string');
    assert.ok(item.id.trim().length > 0, '按需段落缺少 id');
    assert.equal(typeof item.title, 'string');
    assert.ok(item.title.trim().length > 0, `${item.id} 缺少 title`);
    assert.equal(typeof item.text, 'string');
    assert.ok(item.text.trim().length > 0, `${item.id} 缺少正文`);
    const lines = item.text.split('\n');
    assert.ok(lines.length <= MAX_ON_DEMAND_LINES, `${item.id} 有 ${lines.length} 行，超过 ${MAX_ON_DEMAND_LINES} 行上限`);
  }
});

test('registerSkills：注入假 ctx 后注册 9 个技能，disposer 可调用', () => {
  const captured = [];
  const runtime = createFakeRuntime();
  const ctx = {
    skills: {
      register(definition) {
        captured.push(definition);
        return () => {};
      }
    },
    get: () => undefined
  };

  const dispose = registerSkills(ctx, runtime);
  assert.equal(typeof dispose, 'function');
  assert.equal(captured.length, 9, '应注册 9 个技能');
  assert.deepEqual(captured.map((item) => item.name).sort(), [...EXPECTED_NAMES].sort());
  for (const definition of captured) {
    assert.deepEqual(Object.keys(definition).sort(), ['content', 'description', 'name']);
  }
  assert.equal(resolveSkillsService(ctx), ctx.skills);
  dispose();
  assert.ok(runtime.records.some((record) => record.kind === 'skills/registered'));
});

test('registerSkills：缺少 skills 服务时 Fail-Open，单项失败不影响其它技能', () => {
  const runtime = createFakeRuntime();
  const emptyCtx = { get: () => undefined };
  const emptyDispose = registerSkills(emptyCtx, runtime);
  assert.equal(typeof emptyDispose, 'function');
  emptyDispose();
  assert.ok(runtime.records.some((record) => record.kind === 'skills/unavailable'));
  assert.equal(resolveSkillsService(emptyCtx), null);

  // 由 ctx.get 提供 skills 服务，且第 3 个技能注册抛错
  const captured = [];
  let calls = 0;
  const flakyCtx = {
    get(name) {
      if (name !== 'skills') return undefined;
      return {
        register(definition) {
          calls += 1;
          if (calls === 3) throw new Error('boom');
          captured.push(definition);
          return () => {};
        }
      };
    }
  };
  const dispose = registerSkills(flakyCtx, runtime);
  assert.equal(captured.length, 8, '单项失败后其余 8 个仍应注册');
  assert.ok(runtime.records.some((record) => record.kind === 'skills/register-failed'));
  dispose();
});
