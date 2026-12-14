/**
 * 天工（TianGong）JSON Schema 子集到 zod v3 raw shape 的转换
 *
 * 共享操作层（src/operations/）用中性 JSON Schema 描述工具入参：DSH 宿主直接使用该 JSON Schema，
 * MCP 适配层则需要 zod。本模块把前者转成 MCP SDK `registerTool` 接受的 zod v3 raw shape。
 *
 * 只接受下面显式列出的构造。遇到未支持的关键字、非法的类型组合或取值一律抛
 * UnsupportedJsonSchemaError，绝不静默丢掉约束：静默降级会让模型看到的入参契约与真实校验不一致。
 *
 * 支持的子集：
 * - type：object / string / number / integer / boolean / array（单个字符串），
 *   或 [基础类型, "null"] 形式的可空联合（只允许一个非 null 基础类型）
 * - object：properties、required、additionalProperties
 *   （true / false，或不声明 properties 时表示键值映射的值 schema）
 * - array：items（单个 schema，不支持元组）、minItems、maxItems
 * - number / integer：minimum、maximum
 * - string：enum（非空、元素互不相同，不支持可空联合）、minLength、maxLength
 * - 属性说明：description；可选属性默认值：default（仅限非必填项）
 * - optional：属性名不在 required 中即为可选
 *
 * 根级 additionalProperties：MCP SDK 的 inputSchema 只接受 raw shape，raw shape 无法携带根级
 * 严格模式；SDK 会用非严格 zod 对象包裹，并在 tools/list 中统一输出 additionalProperties: false，
 * 与既有 MCP 实现行为一致。因此根级只接受与现状等价的声明（true / false 都不改变行为），
 * 声明为内联 schema 时抛错。
 */

import { z } from 'zod';

export const UNSUPPORTED_JSON_SCHEMA = 'UNSUPPORTED_JSON_SCHEMA';

/**
 * 不支持的 JSON Schema 构造（调用方据此区分“契约写错”与运行时业务错误）
 */
export class UnsupportedJsonSchemaError extends Error {
  constructor(message, path) {
    super(`${message}（位置：${path}）`);
    this.name = 'UnsupportedJsonSchemaError';
    this.code = UNSUPPORTED_JSON_SCHEMA;
    this.path = path;
  }
}

function fail(message, path) {
  throw new UnsupportedJsonSchemaError(message, path);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(node, key) {
  return Object.prototype.hasOwnProperty.call(node, key);
}

function assertPlainObject(value, path, label) {
  if (!isPlainObject(value)) fail(`${label}必须是对象`, path);
}

function assertKeywords(node, allowed, path) {
  for (const key of Object.keys(node)) {
    if (!allowed.has(key)) fail(`不支持的 JSON Schema 关键字：${key}`, path);
  }
}

function assertFiniteNumber(value, keyword, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${keyword} 必须是有限数值`, path);
  }
}

function assertNonNegativeInt(value, keyword, path) {
  if (!Number.isInteger(value) || value < 0) fail(`${keyword} 必须是非负整数`, path);
}

const COMMON_KEYWORDS = new Set(['type', 'description', 'default', 'enum']);
// boolean 只接受公共关键字（enum 另在 buildBase 里按 type 单独判定）
const SCALAR_KEYWORDS = new Set(COMMON_KEYWORDS);
// string 额外允许长度上下限；enum 分支仍只接受公共关键字
const STRING_KEYWORDS = new Set([...COMMON_KEYWORDS, 'minLength', 'maxLength']);
const NUMBER_KEYWORDS = new Set([...COMMON_KEYWORDS, 'minimum', 'maximum']);
const ARRAY_KEYWORDS = new Set([...COMMON_KEYWORDS, 'items', 'minItems', 'maxItems']);
const OBJECT_KEYWORDS = new Set([...COMMON_KEYWORDS, 'properties', 'required', 'additionalProperties']);
const ROOT_KEYWORDS = new Set(['type', 'description', 'properties', 'required', 'additionalProperties']);

/**
 * 读取 type：单个字符串类型，或 [基础类型, "null"] 形式的可空联合
 */
function readType(node, path) {
  if (node.type === undefined) fail('缺少 type', path);
  if (typeof node.type === 'string') return { type: node.type, nullable: false };
  if (Array.isArray(node.type)) {
    const nullCount = node.type.filter((item) => item === 'null').length;
    const baseTypes = node.type.filter((item) => item !== 'null');
    if (nullCount !== 1 || baseTypes.length !== 1 || typeof baseTypes[0] !== 'string') {
      fail('type 只支持单个字符串类型，或 [基础类型, "null"] 的可空联合', path);
    }
    return { type: baseTypes[0], nullable: true };
  }
  fail('type 只支持单个字符串类型，或 [基础类型, "null"] 的可空联合', path);
}

/**
 * 读取并校验 default：只允许出现在非必填项上，取值必须与声明的 type / enum 一致
 */
function readDefault(node, path, matches) {
  if (!hasOwn(node, 'default')) return { present: false, value: undefined };
  if (!matches(node.default)) fail('default 的取值与声明的 type / enum 不匹配', path);
  return { present: true, value: node.default };
}

function applyDescription(schema, node, path) {
  if (node.description === undefined) return schema;
  if (typeof node.description !== 'string' || node.description.length === 0) {
    fail('description 必须是非空字符串', path);
  }
  return schema.describe(node.description);
}

function applyNumberBounds(schema, node, path) {
  const { minimum, maximum } = node;
  if (minimum !== undefined) assertFiniteNumber(minimum, 'minimum', path);
  if (maximum !== undefined) assertFiniteNumber(maximum, 'maximum', path);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    fail('minimum 不能大于 maximum', path);
  }
  let next = schema;
  if (minimum !== undefined) next = next.min(minimum);
  if (maximum !== undefined) next = next.max(maximum);
  return next;
}

/**
 * 应用字符串长度上下限（minLength / maxLength）
 */
function applyStringBounds(schema, node, path) {
  const { minLength, maxLength } = node;
  if (minLength !== undefined) assertNonNegativeInt(minLength, 'minLength', path);
  if (maxLength !== undefined) assertNonNegativeInt(maxLength, 'maxLength', path);
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    fail('minLength 不能大于 maxLength', path);
  }
  let next = schema;
  if (minLength !== undefined) next = next.min(minLength);
  if (maxLength !== undefined) next = next.max(maxLength);
  return next;
}

function buildEnumBase(node, path) {
  const values = node.enum;
  if (!Array.isArray(values) || values.length === 0) fail('enum 必须是非空数组', path);
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string') fail('enum 只支持字符串取值', path);
    if (seen.has(value)) fail(`enum 存在重复取值：${value}`, path);
    seen.add(value);
  }
  return { base: z.enum(values), accepts: (value) => typeof value === 'string' && seen.has(value) };
}

function buildObjectSchema(node, path) {
  const additionalProperties = readAdditionalProperties(node, `${path}.additionalProperties`);
  // 不声明 properties 时，additionalProperties 的值 schema 表示纯键值映射（zod 的 z.record）
  if (node.properties === undefined) {
    if (additionalProperties.mode !== 'record') {
      fail('object 缺少 properties；无声明属性的对象必须用 additionalProperties 值 schema 表示键值映射', path);
    }
    return z.record(convertNode(additionalProperties.node, `${path}.additionalProperties`, true));
  }
  if (additionalProperties.mode === 'record') {
    fail('object 不支持同时声明 properties 与 additionalProperties 值 schema', path);
  }
  const { shape } = buildObjectParts(node, path);
  const object = z.object(shape);
  return additionalProperties.mode === 'strict' ? object.strict() : object;
}

/**
 * 按声明的 type 构建基础 schema，返回 base 与 default 取值校验函数
 */
function buildBase(node, path, type) {
  if (node.enum !== undefined) {
    if (type !== 'string') fail('enum 只支持 type: string', path);
    assertKeywords(node, SCALAR_KEYWORDS, path);
    return buildEnumBase(node, path);
  }
  switch (type) {
    case 'string':
      assertKeywords(node, STRING_KEYWORDS, path);
      return {
        base: applyStringBounds(z.string(), node, path),
        accepts: (value) => typeof value === 'string'
      };
    case 'number':
      assertKeywords(node, NUMBER_KEYWORDS, path);
      return {
        base: applyNumberBounds(z.number(), node, path),
        accepts: (value) => typeof value === 'number' && Number.isFinite(value)
      };
    case 'integer':
      assertKeywords(node, NUMBER_KEYWORDS, path);
      return {
        base: applyNumberBounds(z.number().int(), node, path),
        accepts: (value) => Number.isInteger(value)
      };
    case 'boolean':
      assertKeywords(node, SCALAR_KEYWORDS, path);
      return { base: z.boolean(), accepts: (value) => typeof value === 'boolean' };
    case 'array': {
      assertKeywords(node, ARRAY_KEYWORDS, path);
      if (node.items === undefined) fail('array 缺少 items（不支持无约束数组）', path);
      if (Array.isArray(node.items)) fail('array 只支持单个 items schema，不支持元组', path);
      const itemSchema = convertNode(node.items, `${path}.items`, true);
      let base = z.array(itemSchema);
      if (node.minItems !== undefined) {
        assertNonNegativeInt(node.minItems, 'minItems', path);
        base = base.min(node.minItems);
      }
      if (node.maxItems !== undefined) {
        assertNonNegativeInt(node.maxItems, 'maxItems', path);
        base = base.max(node.maxItems);
      }
      if (node.minItems !== undefined && node.maxItems !== undefined && node.minItems > node.maxItems) {
        fail('minItems 不能大于 maxItems', path);
      }
      return { base, accepts: (value) => Array.isArray(value) };
    }
    case 'object':
      assertKeywords(node, OBJECT_KEYWORDS, path);
      return { base: buildObjectSchema(node, path), accepts: isPlainObject };
    default:
      return fail(`不支持的 type：${type}`, path);
  }
}

/**
 * 转换单个属性（含数组元素、嵌套对象属性）
 * required 为 true 时该值必须出现，且不接受 default
 */
function convertNode(node, path, required) {
  if (!isPlainObject(node)) fail('属性 schema 必须是对象', path);
  const { type, nullable } = readType(node, path);
  if (nullable && node.enum !== undefined) fail('enum 不支持可空联合类型', path);
  const built = buildBase(node, path, type);
  let base = built.base;
  let accepts = built.accepts;
  if (nullable) {
    base = base.nullable();
    const innerAccepts = accepts;
    accepts = (value) => value === null || innerAccepts(value);
  }
  const fallback = readDefault(node, path, accepts);
  if (fallback.present && required) {
    // zod 的 default 会让该字段在 tools/list 中出现为非必填，与声明的 required 冲突，
    // 因此直接拒绝而不是静默改写契约。
    fail('必填项或数组元素不支持 default', path);
  }
  let schema = base;
  if (!required) {
    schema = schema.optional();
    if (fallback.present) schema = schema.default(fallback.value);
  }
  return applyDescription(schema, node, path);
}

function readRequired(node, properties, path) {
  const required = node.required;
  const requiredSet = new Set();
  if (required === undefined) return requiredSet;
  if (!Array.isArray(required)) fail('required 必须是字符串数组', path);
  for (const key of required) {
    if (typeof key !== 'string') fail('required 必须是字符串数组', path);
    if (!hasOwn(properties, key)) fail(`required 引用了未声明的属性：${key}`, path);
    if (requiredSet.has(key)) fail(`required 存在重复属性：${key}`, path);
    requiredSet.add(key);
  }
  return requiredSet;
}

function readAdditionalProperties(node, path) {
  const value = node.additionalProperties;
  if (value === undefined || value === true) return { mode: 'passthrough' };
  if (value === false) return { mode: 'strict' };
  if (isPlainObject(value)) return { mode: 'record', node: value };
  return fail('additionalProperties 只支持 true、false 或单个值 schema', path);
}

function buildObjectParts(node, path) {
  if (node.properties === undefined) fail('object 缺少 properties', path);
  assertPlainObject(node.properties, `${path}.properties`, 'properties');
  const properties = node.properties;
  const requiredSet = readRequired(node, properties, `${path}.required`);
  const shape = {};
  for (const key of Object.keys(properties)) {
    if (!key) fail('属性名不能为空', path);
    shape[key] = convertNode(properties[key], `${path}.${key}`, requiredSet.has(key));
  }
  return { shape };
}

/**
 * 把中性 JSON Schema 转成 MCP SDK `registerTool` 使用的 zod v3 raw shape
 * 根节点必须是 type: object，返回值可直接放进 inputSchema
 */
export function jsonSchemaToZodRawShape(schema) {
  if (!isPlainObject(schema)) fail('JSON Schema 根节点必须是对象', '$');
  assertKeywords(schema, ROOT_KEYWORDS, '$');
  if (schema.type !== 'object') fail('JSON Schema 根节点必须声明 type: object', '$');
  if (readAdditionalProperties(schema, '$.additionalProperties').mode === 'record') {
    fail('根级 additionalProperties 不支持内联值 schema', '$');
  }
  return buildObjectParts(schema, '$').shape;
}
