/**
 * 天工（TianGong）「已常驻」判定（§6.1 去重送达）
 * - 读取宿主会常驻进系统提示的规则：AG 用户级规则、已启用插件的 rules/*.md（含天工常驻规则）、工作区规则文件，
 *   并展开其中的 @[标题](路径) 引用（W0 实测 AG 会把引用展开成正文常驻；最多两层、24 个被引用文件）
 * - 判定方法（写入方案 §12「W1b 实施说明」）见 resident-memory-ids.mjs（与宿主无关的纯函数）
 * - 只读、零第三方依赖、全链路 Fail-Open：读不到规则时按「没有常驻内容」处理，宁可重复送达也不漏送
 *
 * 本文件只保留 Antigravity 侧的规则来源收集；DSH 不读取 AG 目录，改用宿主注入的
 * collectResidentCorpus 或空常驻正文。
 */

import { dirname, join } from 'node:path';
import { listResidentRuleSources } from './prefix-fingerprint.mjs';
import { MAX_HOST_RULE_BYTES, TIANGONG_RULES_REL, readRuleFile, residentPathKey } from './rule-file.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';
import {
  findResidentMemoryIds,
  iterateRuleReferences,
  normalizeResidentText,
  resolveRuleReference
} from './resident-memory-ids.mjs';

export {
  findResidentMemoryIds,
  iterateRuleReferences,
  normalizeResidentText,
  resolveRuleReference,
  residentPathKey
};

const MAX_REFERENCE_DEPTH = 2;
const MAX_REFERENCED_FILES = 24;
const MAX_REFERENCED_FILE_BYTES = 512 * 1024;
// 被引用文件合计最多读 2 MB。天工自己的常驻文件沿用接入端 1 MB 上限，其他引用单份最多 512 KB。
// 超出部分按「没有常驻内容」处理（宁可重复送达也不漏送）
export const MAX_REFERENCED_TOTAL_BYTES = 2 * 1024 * 1024;

/**
 * 汇总常驻规则正文（含引用展开），返回 { paths: Set<规范路径>, normalized: 归一化正文, fileCount, referencedBytes }
 * 被引用文件合计最多读 MAX_REFERENCED_TOTAL_BYTES（maxReferencedBytes 可覆盖，供单测）
 */
export function collectResidentCorpus(opts = {}) {
  const { maxReferencedBytes = MAX_REFERENCED_TOTAL_BYTES } = opts;
  const paths = new Set();
  const texts = [];
  let referencedBytes = 0;
  try {
    const { files } = listResidentRuleSources(opts);
    const globalPath = join(resolveTiangongHomeForData(opts), TIANGONG_RULES_REL);
    const globalKey = residentPathKey(globalPath);
    const queue = files.map((f) => ({ path: f.path, text: f.text, depth: 0 }));
    const seen = new Set(files.map((f) => residentPathKey(f.path)));
    let attempted = 0;
    while (queue.length > 0) {
      const item = queue.shift();
      const key = residentPathKey(item.path);
      if (!key || paths.has(key)) continue;
      paths.add(key);
      texts.push(item.text);
      if (item.depth >= MAX_REFERENCE_DEPTH || !item.text.includes('@[')) continue;
      const lines = item.text.split(/\r\n?|\n/);
      for (const { path: target } of iterateRuleReferences(lines, dirname(item.path), globalPath)) {
        if (attempted >= MAX_REFERENCED_FILES || referencedBytes >= maxReferencedBytes) break;
        const targetKey = residentPathKey(target);
        if (!targetKey || seen.has(targetKey)) continue;
        seen.add(targetKey);
        attempted += 1;
        const limit = targetKey === globalKey ? MAX_HOST_RULE_BYTES : MAX_REFERENCED_FILE_BYTES;
        const file = readRuleFile(target, Math.min(limit, maxReferencedBytes - referencedBytes));
        referencedBytes += file.buf?.length || 0;
        if (!file.exists || file.text === null) continue;
        queue.push({ path: target, text: file.text, depth: item.depth + 1 });
      }
    }
  } catch {
    // Fail-Open
  }
  return { paths, normalized: normalizeResidentText(texts.join('\n')), fileCount: paths.size, referencedBytes };
}

/** 显式标注：本模块是 Antigravity 规则来源收集器，DSH 不得静态依赖。 */
export const RESIDENT_CORPUS_HOST = 'antigravity';

/** 供宿主入口把收集器注入共享判定，避免共享模块静态依赖本文件。 */
export function residentCorpusForHost(opts = {}) {
  return collectResidentCorpus(opts);
}
