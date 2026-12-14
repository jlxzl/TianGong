/**
 * 天工（TianGong）「已常驻」判定的通用部分
 *
 * 只含与宿主无关的纯函数：规则引用解析、常驻正文归一化、按正文判定记忆是否已常驻。
 * 需要读取宿主规则文件的收集逻辑（AG 用户级规则、插件 rules、工作区规则）留在
 * resident-rules.mjs，由宿主入口按需注入，DSH 版不依赖 Antigravity 目录。
 */

import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, resolve } from 'node:path';
import { applicabilityOf } from './memory-delivery-format.mjs';
import { RESIDENT_RULE_TITLE, residentPathKey } from './rule-file.mjs';

export { residentPathKey };
const MIN_BODY_SIGNATURE_CHARS = 12;
const BODY_SIGNATURE_CHARS = 60;
const MIN_TITLE_SIGNATURE_CHARS = 6;
const MIN_CONDITION_SIGNATURE_CHARS = 8;
const CONDITION_SIGNATURE_CHARS = 20;

/**
 * 归一化正文用于包含判断：转小写，去掉空白、标点与符号（Markdown 标记与排版差异不影响判定）
 */
export function normalizeResidentText(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 解析规则里 @[标题](路径) 的目标：支持 ~、file:// 与相对路径（相对引用它的规则文件所在目录）；网址不展开
 */
export function resolveRuleReference(rawTarget, baseDir) {
  let target = String(rawTarget || '').trim().replace(/^<|>$/g, '');
  if (!target) return '';
  if (/^file:\/\//i.test(target)) {
    try {
      target = fileURLToPath(target);
    } catch {
      return '';
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    return '';
  }
  if (/^[\\/]{2}/.test(target)) return '';
  if (target === '~') target = homedir();
  else if (/^~[\\/]/.test(target)) target = join(homedir(), target.slice(2));
  try {
    return isAbsolute(target) ? resolve(target) : resolve(baseDir || '.', target);
  } catch {
    return '';
  }
}

/**
 * 单向扫描每行，路径内的圆括号按层次配对。共用同一条解析路径决定接入、撤销与引用展开。
 * 旧版生成的单边括号路径仅在整行完全指向已知常驻文件时识别，避免误删用户注释或后面的引用。
 */
export function* iterateRuleReferences(lines, baseDir, globalPath) {
  const abs = resolve(globalPath).replace(/\\/g, '/');
  const home = resolve(homedir()).replace(/\\/g, '/');
  const prefix = '@[' + RESIDENT_RULE_TITLE + '](';
  const legacy = prefix + abs + ')';
  const legacyHome = abs.startsWith(home + '/') ? prefix + '~' + abs.slice(home.length) + ')' : '';
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes('@[')) continue;
    const line = lines[index].trim();
    if (line === legacy || line === legacyHome) {
      yield { path: globalPath, whole: true, index };
      continue;
    }
    let pos = 0;
    while (pos < line.length) {
      const start = line.indexOf('@[', pos);
      if (start < 0) break;
      const close = line.indexOf(']', start + 2);
      if (close < 0) break;
      pos = close + 1;
      if (line[pos] !== '(') continue;
      const from = ++pos;
      let depth = 1;
      while (pos < line.length && depth > 0) {
        const ch = line[pos++];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
      }
      if (depth !== 0) break;
      const path = resolveRuleReference(line.slice(from, pos - 1), baseDir);
      if (path) yield { path, whole: start === 0 && pos === line.length, index };
    }
  }
}

/**
 * 按常驻规则正文判定哪些记忆已常驻：返回 { resident: Set<编号>, indexResident: Set<编号> }
 */
export function findResidentMemoryIds(entries, corpus) {
  const resident = new Set();
  const indexResident = new Set();
  if (!corpus || (!corpus.normalized && (!corpus.paths || corpus.paths.size === 0))) return { resident, indexResident };
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e) continue;
    const refs = [e.filePath, e.sourceRef].filter(Boolean).map(residentPathKey);
    if (refs.some((r) => corpus.paths.has(r))) {
      resident.add(e.id);
      continue;
    }
    if (!corpus.normalized) continue;
    const body = normalizeResidentText(e.bodyFull || e.guidance || '');
    if (body.length >= MIN_BODY_SIGNATURE_CHARS && corpus.normalized.includes(body.slice(0, BODY_SIGNATURE_CHARS))) {
      resident.add(e.id);
      continue;
    }
    const title = normalizeResidentText(e.title);
    const cond = normalizeResidentText(applicabilityOf(e)).slice(0, CONDITION_SIGNATURE_CHARS);
    if (
      title.length >= MIN_TITLE_SIGNATURE_CHARS &&
      cond.length >= MIN_CONDITION_SIGNATURE_CHARS &&
      corpus.normalized.includes(title) &&
      corpus.normalized.includes(cond)
    ) {
      indexResident.add(e.id);
    }
  }
  return { resident, indexResident };
}

/** 空常驻正文：宿主未注入规则来源时的保守值（宁可重复送达也不漏送）。 */
export function emptyResidentCorpus() {
  return { paths: new Set(), normalized: '', fileCount: 0, referencedBytes: 0 };
}
