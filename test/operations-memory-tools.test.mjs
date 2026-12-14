/**
 * 天工（TianGong）共享记忆操作层与 JSON Schema → zod 转换单测
 * - MEMORY_TOOL_SPECS 的名字、标题、描述、JSON Schema 与 MCP 现状逐字一致
 * - run 的成功 / 失败路径、开关门控与 DSH 宿主需要的输出契约
 * - jsonschema-to-zod 的正常路径与全部拒绝路径（不静默降级）
 * 全部使用独立临时 dataDir 与临时工作区，不读写本机真实插件数据目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { listProjectMemories } from '../src/core/evolution-store.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import {
  MEMORY_TOOL_SPECS,
  MEMORY_TOOLS_DISABLED_MESSAGE,
  SCOPE_LABELS,
  checkMemoryToolsEnabled,
  formatMemoryGetResult,
  formatMemorySaveResult,
  formatMemorySearchResult,
  memoryErrorResult
} from '../src/operations/memory-tools.mjs';
import {
  UNSUPPORTED_JSON_SCHEMA,
  UnsupportedJsonSchemaError,
  jsonSchemaToZodRawShape
} from '../src/operations/jsonschema-to-zod.mjs';
import {
  createTianGongMcpServer,
  formatMemoryGetResult as mcpFormatMemoryGetResult,
  formatMemorySaveResult as mcpFormatMemorySaveResult,
  formatMemorySearchResult as mcpFormatMemorySearchResult
} from '../src/mcp/server.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function spec(name) {
  const found = MEMORY_TOOL_SPECS.find((item) => item.name === name);
  assert.ok(found, `缺少工具契约：${name}`);
  return found;
}

function assertUnsupported(build, pathFragment) {
  assert.throws(build, (err) => {
    assert.ok(err instanceof UnsupportedJsonSchemaError, `应抛 UnsupportedJsonSchemaError，实际 ${err?.name}`);
    assert.equal(err.code, UNSUPPORTED_JSON_SCHEMA);
    if (pathFragment) assert.ok(err.path.includes(pathFragment), `错误路径应包含 ${pathFragment}，实际 ${err.path}`);
    return true;
  });
}

test('共享操作层：5 个记忆工具的名字、标题与描述与 MCP 重构前逐字一致', () => {
  assert.ok(Object.isFrozen(MEMORY_TOOL_SPECS), '工具契约必须是冻结的单一来源');
  assert.deepEqual(
    MEMORY_TOOL_SPECS.map((item) => item.name),
    ['memory_save', 'memory_update', 'memory_forget', 'memory_get', 'memory_search']
  );
  const expected = {
    memory_save: [
      '记下一条记忆',
      '当场记下值得长期记住的内容：用户纠正或确认的做法、用户情况与偏好、项目决策与约束、外部资源指针、避坑经验。先 memory_search 查重，同名会被修订，矛盾时用 supersedes 取代旧条。scope：project（默认，当前工作区，当场生效）、global（跨项目，待用户批准）、repo（协作者都会踩的仓库坑，待批准）。feedback 与 project 必须写 why 与 howToApply；相对日期写成绝对日期；不记密钥、仓库或规则里已有的内容、只与本次会话有关的内容。'
    ],
    memory_update: [
      '修订一条记忆',
      '使用即修订：用到记忆时发现不对、过时或不适用，当场修订并写明原因。项目记忆当场生效（可撤销），全局记忆与仓库共享经验生成待批提案。'
    ],
    memory_forget: [
      '删除一条记忆',
      '删除已不成立的记忆并写明原因。项目记忆当场删除（修订历史保留原文，可撤销），全局记忆与仓库共享经验生成待批提案。'
    ],
    memory_get: [
      '读取记忆全文',
      '按编号读取记忆全文（开局索引与检索结果里的 #编号，一次最多 10 条）。用到时发现不对、过时或不适用，当场用 memory_update 或 memory_forget 修订。'
    ],
    memory_search: [
      '检索记忆',
      '按关键词检索天工记忆（中英文子串，含已导入的外部记忆），返回编号、类型、标题与片段；写入前先查重。'
    ]
  };
  for (const item of MEMORY_TOOL_SPECS) {
    assert.equal(item.title, expected[item.name][0], `${item.name} 标题必须逐字一致`);
    assert.equal(item.description, expected[item.name][1], `${item.name} 描述必须逐字一致`);
    assert.equal(typeof item.run, 'function', `${item.name} 必须提供 run`);
  }
});

test('共享操作层：JSON Schema 的字段顺序、必填项、枚举与边界与 MCP 重构前一致', () => {
  assert.deepEqual(spec('memory_save').parameters, {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference', 'lesson'] },
      title: { type: 'string' },
      body: { type: 'string' },
      why: { type: 'string' },
      howToApply: { type: 'string' },
      scope: { type: 'string', enum: ['project', 'global', 'repo'] },
      workspaceRoot: { type: 'string', description: '当前工作区绝对路径（project 与 repo 必填）' },
      description: { type: 'string' },
      hosts: { type: 'array', items: { type: 'string' }, description: '宿主专属写法时标注，如 antigravity' },
      triggers: {
        type: 'object',
        properties: {
          errorCategories: { type: 'array', items: { type: 'string' } },
          commands: { type: 'array', items: { type: 'string' } },
          paths: { type: 'array', items: { type: 'string' } },
          keywords: { type: 'array', items: { type: 'string' } },
          behaviors: { type: 'array', items: { type: 'string' } }
        },
        additionalProperties: false,
        description: '情境提醒条件：errorCategories 报错类别（如 pwsh_parser_error）、commands 命令模式（按词连续匹配，* 代表任意一个词）、paths 路径 glob、keywords 关键词、behaviors 行为条件（answer_before_act：用户提问后还没回答就编辑或执行改动类命令）。修订时只替换传入的类别'
      },
      supersedes: { type: 'array', items: { type: 'integer' } }
    },
    required: ['type', 'title', 'body'],
    additionalProperties: false
  });

  assert.deepEqual(Object.keys(spec('memory_update').parameters.properties), [
    'id', 'reason', 'title', 'body', 'why', 'howToApply', 'description', 'type', 'hosts', 'triggers'
  ]);
  assert.deepEqual(spec('memory_update').parameters.required, ['id', 'reason']);

  assert.deepEqual(spec('memory_forget').parameters, {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      reason: { type: 'string' }
    },
    required: ['id', 'reason'],
    additionalProperties: false
  });

  assert.deepEqual(spec('memory_get').parameters, {
    type: 'object',
    properties: {
      ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 10 }
    },
    required: ['ids'],
    additionalProperties: false
  });

  assert.deepEqual(Object.keys(spec('memory_search').parameters.properties), ['query', 'workspaceRoot', 'type', 'limit']);
  assert.deepEqual(spec('memory_search').parameters.required, ['query']);
  assert.deepEqual(spec('memory_search').parameters.properties.limit, { type: 'integer', minimum: 1, maximum: 20 });
  for (const item of MEMORY_TOOL_SPECS) {
    assert.equal(item.parameters.type, 'object', `${item.name} 根节点必须是 object`);
    assert.equal(item.parameters.additionalProperties, false, `${item.name} 根节点必须拒绝额外字段`);
  }
});

test('JSON Schema → zod：五个工具的 raw shape 可校验且未知根键按 MCP 现状剥离', () => {
  for (const item of MEMORY_TOOL_SPECS) {
    const shape = jsonSchemaToZodRawShape(item.parameters);
    assert.deepEqual(Object.keys(shape), Object.keys(item.parameters.properties), `${item.name} 字段顺序必须保持`);
    for (const value of Object.values(shape)) assert.ok(value instanceof z.ZodType, `${item.name} 的 raw shape 必须是 zod v3 类型`);
  }

  const save = z.object(jsonSchemaToZodRawShape(spec('memory_save').parameters));
  const parsed = save.parse({
    type: 'lesson',
    title: '构建前检查',
    body: '先核对脚本',
    triggers: { commands: ['npm run build'] },
    'command-never-echo': ['ignored-root-key']
  });
  assert.equal('command-never-echo' in parsed, false, '根级未知键由 zod 对象剥离，与既有 MCP 行为一致');
  assert.deepEqual(parsed.triggers, { commands: ['npm run build'] });
  assert.throws(() => save.parse({ type: 'lesson', title: '缺少正文' }), (err) => err instanceof z.ZodError, '缺少必填字段必须拒绝');
  assert.throws(() => save.parse({ type: 'bogus', title: 't', body: 'b' }), (err) => err instanceof z.ZodError, '枚举外取值必须拒绝');
  assert.throws(
    () => save.parse({ type: 'lesson', title: 't', body: 'b', triggers: { 'command-never-echo': ['x'] } }),
    (err) => err instanceof z.ZodError && /unrecognized_keys/.test(err.message),
    '提醒条件未知分组必须按 strictObject 拒绝（MCP 侧据此给出中文提示）'
  );

  const get = z.object(jsonSchemaToZodRawShape(spec('memory_get').parameters));
  assert.deepEqual(get.parse({ ids: [1, 2] }), { ids: [1, 2] });
  assert.throws(() => get.parse({ ids: [] }), (err) => err instanceof z.ZodError, 'ids 至少 1 项');
  assert.throws(() => get.parse({ ids: Array.from({ length: 11 }, (_, i) => i + 1) }), (err) => err instanceof z.ZodError, 'ids 最多 10 项');

  const search = z.object(jsonSchemaToZodRawShape(spec('memory_search').parameters));
  assert.deepEqual(search.parse({ query: '缓存', limit: 20 }), { query: '缓存', limit: 20 });
  assert.throws(() => search.parse({ query: '缓存', limit: 0 }), (err) => err instanceof z.ZodError, 'limit 下界 1');
  assert.throws(() => search.parse({ query: '缓存', limit: 21 }), (err) => err instanceof z.ZodError, 'limit 上界 20');
});

test('JSON Schema → zod：可选属性 default 生效，必填项拒绝 default', () => {
  const shape = jsonSchemaToZodRawShape({
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['fast', 'safe'], default: 'safe', description: '执行模式' },
      count: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
      tags: { type: 'array', items: { type: 'string' }, default: [] },
      flag: { type: 'boolean' }
    },
    additionalProperties: false
  });
  const schema = z.object(shape);
  assert.deepEqual(schema.parse({}), { mode: 'safe', count: 3, tags: [] });
  assert.deepEqual(schema.parse({ mode: 'fast', count: 5, tags: ['a'], flag: false }), {
    mode: 'fast', count: 5, tags: ['a'], flag: false
  });
  assert.throws(() => schema.parse({ count: 6 }), (err) => err instanceof z.ZodError, 'default 之外仍按边界校验');

  assertUnsupported(() => jsonSchemaToZodRawShape({
    type: 'object',
    properties: { mode: { type: 'string', default: 'safe' } },
    required: ['mode'],
    additionalProperties: false
  }), '.mode');
});

test('JSON Schema → zod：未支持的构造直接抛错，不静默降级', () => {
  const cases = [
    [() => jsonSchemaToZodRawShape(null), '$'],
    [() => jsonSchemaToZodRawShape({ type: 'string', properties: {} }), '$'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: {}, $ref: '#/x' }), '$'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: {}, oneOf: [] }), '$'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { $ref: '#/defs/a' } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { oneOf: [{ type: 'string' }] } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', pattern: '^x' } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', format: 'uri' } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', minimum: 1 } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'array' } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'array', items: [{ type: 'string' }] } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 1 } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'object', properties: {}, additionalProperties: { type: 'string' } } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'object', additionalProperties: false } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'null' } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { properties: {} } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', enum: [] } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', enum: ['x', 'x'] } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', enum: [1, 2] } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'integer', enum: ['1'] } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] }), '.required'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'] }), '.required'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string' } }, required: 'a' }), '.required'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', default: 1 } } }), '.a'],
    [() => jsonSchemaToZodRawShape({ type: 'object', properties: { a: { type: 'string', description: '' } } }), '.a']
  ];
  for (const [build, pathFragment] of cases) assertUnsupported(build, pathFragment);
});

test('JSON Schema → zod：可空联合、字符串长度与键值映射', () => {
  const shape = jsonSchemaToZodRawShape({
    type: 'object',
    properties: {
      port: { type: ['integer', 'null'], minimum: 1, maximum: 65535 },
      name: { type: 'string', minLength: 1, maxLength: 8 },
      env: { type: 'object', additionalProperties: { type: 'string' } }
    },
    additionalProperties: false
  });
  const schema = z.object(shape);
  assert.deepEqual(schema.parse({ port: 8080, name: 'web', env: { MODE: 'dev' } }), {
    port: 8080, name: 'web', env: { MODE: 'dev' }
  });
  assert.deepEqual(schema.parse({ port: null, env: { MODE: 'dev' } }), { port: null, env: { MODE: 'dev' } });
  assert.throws(() => schema.parse({ name: '' }), (err) => err instanceof z.ZodError, 'minLength 下界生效');
  assert.throws(() => schema.parse({ name: 'x'.repeat(9) }), (err) => err instanceof z.ZodError, 'maxLength 上界生效');
  assert.throws(() => schema.parse({ env: { MODE: 1 } }), (err) => err instanceof z.ZodError, '映射值类型仍校验');
  assertUnsupported(() => jsonSchemaToZodRawShape({
    type: 'object',
    properties: { a: { type: ['string', 'integer'] } }
  }), '.a');
  assertUnsupported(() => jsonSchemaToZodRawShape({
    type: 'object',
    properties: { a: { type: ['string', 'null'], enum: ['x'] } }
  }), '.a');
});

test('run 成功路径：写、读、检索、修订、删除的文本与结构化输出', () => {
  const dataDir = makeTempDir('tg-ops-mem-');
  const ws = join(makeTempDir('tg-ops-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });

  const saved = spec('memory_save').run({
    type: 'feedback',
    title: '提问先回答',
    body: '用户提问时先回答再动手',
    why: '用户多次纠正',
    howToApply: '最后一条消息是提问时',
    workspaceRoot: ws
  }, { dataDir });
  assert.equal(saved.ok, true);
  assert.match(saved.text, /^记忆已保存：项目记忆 #\d+/);
  assert.equal(saved.text, formatMemorySaveResult(saved.structured), '成功文本必须直接来自共享格式化函数');
  const id = saved.structured.id;
  assert.ok(Number.isInteger(id) && id > 0);

  const got = spec('memory_get').run({ ids: [id] }, { dataDir });
  assert.equal(got.ok, true);
  assert.match(got.text, /为什么：用户多次纠正/);
  assert.match(got.text, /适用条件：最后一条消息是提问时/);
  assert.equal(got.text, formatMemoryGetResult(got.structured));

  const found = spec('memory_search').run({ query: '先回答', workspaceRoot: ws }, { dataDir });
  assert.equal(found.ok, true);
  assert.match(found.text, new RegExp(`#${id} \\[feedback\\]`));
  assert.equal(found.text, formatMemorySearchResult(found.structured, '先回答'));

  const empty = spec('memory_search').run({ query: '不存在的关键词组合', workspaceRoot: ws }, { dataDir });
  assert.equal(empty.ok, true);
  assert.equal(empty.text, '未检索到与「不存在的关键词组合」相关的记忆');

  const updated = spec('memory_update').run({ id, body: '用户提问时必须先回答', reason: '措辞更准确' }, { dataDir });
  assert.equal(updated.ok, true);
  assert.match(updated.text, /^记忆已修订：/);
  assert.equal(updated.text, `记忆已修订：${updated.structured.message}`);

  const forgot = spec('memory_forget').run({ id, reason: '已写进项目规则' }, { dataDir });
  assert.equal(forgot.ok, true);
  assert.match(forgot.text, /^记忆已删除：/);
  assert.equal(forgot.text, `记忆已删除：${forgot.structured.message}`);

  const afterForget = spec('memory_get').run({ ids: [id] }, { dataDir });
  assert.equal(afterForget.ok, true);
  assert.equal(afterForget.text, `未找到：#${id}`, '删除后按编号不再返回记忆');
});

test('run 失败路径：提示前缀、错误码与字段与 MCP 重构前一致', () => {
  const dataDir = makeTempDir('tg-ops-fail-');
  const ws = join(makeTempDir('tg-ops-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });

  const badSave = spec('memory_save').run({ type: 'feedback', title: 't', body: 'b', workspaceRoot: ws }, { dataDir });
  assert.equal(badSave.ok, false);
  assert.equal(badSave.text, '记忆未保存：feedback 类记忆必须写清 why（为什么）');
  assert.deepEqual(badSave.structured, {
    ok: false,
    code: 'MISSING_WHY',
    message: 'feedback 类记忆必须写清 why（为什么）',
    field: 'why'
  });

  const badUpdate = spec('memory_update').run({ id: 999999, reason: '不存在' }, { dataDir });
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.text, '记忆未修订：未找到记忆 #999999');
  assert.equal(badUpdate.structured.code, 'NOT_FOUND');

  const badForget = spec('memory_forget').run({ id: 999999, reason: '不存在' }, { dataDir });
  assert.equal(badForget.ok, false);
  assert.equal(badForget.text, '记忆未删除：未找到记忆 #999999');
  assert.equal(badForget.structured.code, 'NOT_FOUND');

  const badGet = spec('memory_get').run({ ids: [] }, { dataDir });
  assert.equal(badGet.ok, false);
  assert.equal(badGet.text, '记忆读取失败：ids 至少包含一个正整数编号');
  assert.equal(badGet.structured.code, 'INVALID_PARAMS');

  const badSearch = spec('memory_search').run({ query: '   ' }, { dataDir });
  assert.equal(badSearch.ok, false);
  assert.equal(badSearch.text, '记忆检索失败：query 不能为空');
  assert.equal(badSearch.structured.code, 'INVALID_PARAMS');

  // memoryErrorResult 的默认前缀与行为必须保持不变（MCP 与 DSH 共用同一份文案）
  assert.deepEqual(memoryErrorResult({ code: 'X' }), {
    isError: true,
    content: [{ type: 'text', text: '记忆未保存：操作失败' }],
    structuredContent: { ok: false, code: 'X', message: '操作失败' }
  });
});

test('开关门控：五个工具统一返回固定提示与 MEMORY_DISABLED，且不写库', () => {
  const dataDir = makeTempDir('tg-ops-gate-');
  saveSettings({ modules: { quotaGuard: { evolution: { instantMemoryEnabled: false } } } }, { dataDir });

  const gate = checkMemoryToolsEnabled(dataDir);
  assert.equal(gate.allowed, false);
  assert.deepEqual(gate.response.structuredContent, { ok: false, code: 'MEMORY_DISABLED' });
  assert.equal(gate.response.content[0].text, MEMORY_TOOLS_DISABLED_MESSAGE);

  const ws = join(makeTempDir('tg-ops-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const calls = [
    ['memory_save', { type: 'lesson', title: 't', body: 'b', workspaceRoot: ws }],
    ['memory_update', { id: 1, reason: 'r' }],
    ['memory_forget', { id: 1, reason: 'r' }],
    ['memory_get', { ids: [1] }],
    ['memory_search', { query: '关键词' }]
  ];
  for (const [name, args] of calls) {
    const result = spec(name).run(args, { dataDir });
    assert.equal(result.ok, false, `${name} 在开关关闭时必须失败`);
    assert.equal(result.text, MEMORY_TOOLS_DISABLED_MESSAGE, `${name} 必须返回统一提示`);
    assert.deepEqual(result.structured, { ok: false, code: 'MEMORY_DISABLED' });
  }
  assert.deepEqual(listProjectMemories({ dataDir }), [], '开关关闭时不得写入任何记忆');
});

test('DSH 输出契约：run 只产出 ok / text / structured，缺少 dataDir 直接拒绝', () => {
  const dataDir = makeTempDir('tg-ops-contract-');
  const ws = join(makeTempDir('tg-ops-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });

  const ok = spec('memory_save').run({ type: 'lesson', title: '契约样例', body: '正文', workspaceRoot: ws }, { dataDir });
  const failed = spec('memory_get').run({ ids: [] }, { dataDir });
  for (const result of [ok, failed]) {
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'structured', 'text'], '中性结果只暴露 ok / text / structured');
    assert.equal(typeof result.ok, 'boolean');
    assert.equal(typeof result.text, 'string');
    assert.ok(result.text.length > 0);
    assert.equal(typeof result.structured, 'object');
    assert.equal(result.structured !== null, true);
    assert.doesNotThrow(() => JSON.stringify(result.structured), 'structured 必须可序列化给宿主输出');
  }
  assert.equal(ok.ok, true);
  assert.equal(ok.structured.ok, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.structured.ok, false);
  assert.equal(SCOPE_LABELS.project_private, '项目记忆');

  assert.throws(
    () => spec('memory_get').run({ ids: [1] }, {}),
    /记忆工具运行必须提供独立 dataDir/,
    '缺少 dataDir 时不得落到本机真实插件数据目录'
  );
});

test('共享操作层不依赖 MCP SDK 与 zod：静态导入闭包只含仓库内模块与 node 内置', () => {
  const entry = fileURLToPath(new URL('../src/operations/memory-tools.mjs', import.meta.url));
  const seen = new Set();
  const external = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('.')) {
        walk(resolve(dirname(file), spec));
        continue;
      }
      if (!spec.startsWith('node:')) external.push(`${relative(process.cwd(), file)} -> ${spec}`);
    }
    // 动态 import 同样不得指向第三方包
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = match[1];
      if (!spec.startsWith('.') && !spec.startsWith('node:')) external.push(`dynamic -> ${spec}`);
    }
  };
  walk(entry);
  assert.deepEqual(external, [], '共享操作层只能依赖仓库内相对路径与 node 内置模块');
  assert.ok(seen.size > 10, '导入闭包应覆盖记忆服务的核心依赖');
  const source = readFileSync(entry, 'utf8');
  assert.equal(/\bfrom\s+['"]zod['"]/.test(source), false, '共享操作层不得导入 zod');
  assert.equal(source.includes('@modelcontextprotocol/sdk'), false, '共享操作层不得导入 MCP SDK');
});

test('MCP 适配层只剩一份契约与一份格式化实现，工具清单与共享层一致', async t => {
  const dataDir = makeTempDir('tg-ops-mcp-');
  const ws = join(makeTempDir('tg-ops-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });

  // 三个格式化函数必须是同一个函数对象（转出而非复制）
  assert.equal(mcpFormatMemorySaveResult, formatMemorySaveResult);
  assert.equal(mcpFormatMemoryGetResult, formatMemoryGetResult);
  assert.equal(mcpFormatMemorySearchResult, formatMemorySearchResult);

  const src = readFileSync(new URL('../src/mcp/server.mjs', import.meta.url), 'utf8');
  for (const moved of [
    'function formatMemorySaveResult',
    'function formatMemoryGetResult',
    'function formatMemorySearchResult',
    'function memoryErrorResult',
    'function checkMemoryToolsEnabled',
    'SCOPE_LABELS = Object.freeze',
    'z.strictObject',
    '当场记下值得长期记住的内容',
    '按编号读取记忆全文（开局索引'
  ]) {
    assert.equal(src.includes(moved), false, `MCP 适配层不得保留第二份实现或文案：${moved}`);
  }
  assert.ok(src.includes("from '../operations/memory-tools.mjs'"), 'MCP 适配层必须引用共享操作层');
  assert.ok(src.includes("from '../operations/jsonschema-to-zod.mjs'"), 'MCP 适配层必须用 JSON Schema 生成 zod 入参');

  const server = createTianGongMcpServer({ dataDir });
  const client = new Client({ name: 'tg-ops-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await Promise.allSettled([client.close(), server.close()]);
  });

  const listed = await client.listTools();
  const memoryTools = listed.tools.filter((tool) => tool.name.startsWith('memory_'));
  assert.equal(memoryTools.length, MEMORY_TOOL_SPECS.length);
  for (const item of MEMORY_TOOL_SPECS) {
    const tool = memoryTools.find((candidate) => candidate.name === item.name);
    assert.ok(tool, `MCP 缺少工具：${item.name}`);
    assert.equal(tool.title, item.title, `${item.name} 标题必须来自共享契约`);
    assert.equal(tool.description, item.description, `${item.name} 描述必须来自共享契约`);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), Object.keys(item.parameters.properties));
    assert.deepEqual(tool.inputSchema.required, item.parameters.required);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const getTool = memoryTools.find((tool) => tool.name === 'memory_get');
  assert.deepEqual(getTool.inputSchema.properties.ids, {
    type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 10
  });
  const saveTool = memoryTools.find((tool) => tool.name === 'memory_save');
  assert.equal(saveTool.inputSchema.properties.triggers.additionalProperties, false, '提醒条件必须仍是严格对象');
  assert.equal(saveTool.inputSchema.properties.triggers.description, spec('memory_save').parameters.properties.triggers.description);

  // 成功：MCP 文本必须与共享层格式化函数对同一份 structuredContent 的产物逐字一致
  const saved = await client.callTool({
    name: 'memory_save',
    arguments: { type: 'lesson', title: 'MCP 与共享层一致', body: '正文', workspaceRoot: ws }
  });
  assert.equal(saved.isError, undefined);
  assert.equal(saved.content[0].text, formatMemorySaveResult(saved.structuredContent));
  assert.equal(saved.structuredContent.ok, true);

  // 失败：isError 与结构化错误码必须由共享层结果组装，文案不得二次改写
  // （ids 为空会被 zod 入参校验先拦下，这里用能通过入参校验的业务失败：修订不存在的编号）
  const failed = await client.callTool({ name: 'memory_update', arguments: { id: 999999, reason: '不存在' } });
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, '记忆未修订：未找到记忆 #999999');
  assert.deepEqual(failed.structuredContent, {
    ok: false,
    code: 'NOT_FOUND',
    message: '未找到记忆 #999999'
  });
});
