/**
 * 天工（TianGong）CodeGraph 只读依赖图查询与跨切片隐式耦合预警（契约 codegraph-query-v1）
 *
 * 设计铁律：
 * - 独立只读 SQLite 模块：仅以 `{ readOnly: true }` 打开 `.codegraph/codegraph.db` 并执行
 *   `PRAGMA query_only=ON; PRAGMA busy_timeout=0;`，严禁任何写入，严禁导入 Hook 模块
 * - 全链路 Fail-Open：无索引、库损坏、锁冲突或字段缺失时返回结构化不可用状态或空数组
 * - 统一输出相对工作区根的正斜杠 POSIX 路径与纯 JSON 可序列化对象
 */

import { lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectBlueprintGraph, parseRequirementToken } from './blueprint-graph.mjs';
import { detectCodegraphWorkspace } from './codegraph-detect.mjs';

const MTIME_TOLERANCE_MS = 2000;
const SQL_IN_CHUNK_SIZE = 400;
const BARREL_BASENAME_RE = /^(?:index\.[^./]+|__init__\.py|mod\.rs|lib\.rs)$/i;

function emptyDependencyResult(reason, dbPath = '') {
  return {
    available: false,
    reason: String(reason || 'unavailable'),
    dbPath: String(dbPath || ''),
    reverseDepsByFile: {},
    indexedFiles: [],
    freshFiles: [],
    staleFiles: [],
    truncated: false
  };
}

function toPathKey(relPosix) {
  return process.platform === 'win32' ? relPosix.toLowerCase() : relPosix;
}

function normalizeRelPosix(rawPath, projectRootAbs) {
  let text = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!text) return '';

  const isAbsLike = isAbsolute(text) || /^[A-Za-z]:\//.test(text);
  if (isAbsLike) {
    if (!projectRootAbs) return '';
    try {
      const rel = relative(projectRootAbs, resolve(text)).replace(/\\/g, '/');
      if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || /^[A-Za-z]:\//.test(rel)) {
        return '';
      }
      text = rel;
    } catch {
      return '';
    }
  }

  while (text.startsWith('./')) text = text.slice(2);
  while (text.includes('/./')) text = text.replace(/\/\.\//g, '/');
  text = text.replace(/\/+$/, '');
  if (!text || text === '.') return '';
  if (text.split('/').includes('..')) return '';
  return text;
}

function normalizeModifiedAtMs(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e11 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n;
}

function isBarrelFile(relPosix) {
  const base = basename(String(relPosix || ''));
  return BARREL_BASENAME_RE.test(base);
}

function queryDirectReverseEdges(db, rawDstPaths, projectRootAbs) {
  const out = [];
  if (!Array.isArray(rawDstPaths) || rawDstPaths.length === 0) return out;

  for (let offset = 0; offset < rawDstPaths.length; offset += SQL_IN_CHUNK_SIZE) {
    const chunk = rawDstPaths.slice(offset, offset + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const sql =
      `SELECT DISTINCT src.file_path AS src_path, dst.file_path AS dst_path ` +
      `FROM edges e ` +
      `JOIN nodes src ON e.source = src.id ` +
      `JOIN nodes dst ON e.target = dst.id ` +
      `WHERE dst.file_path IN (${placeholders}) ` +
      `AND src.file_path IS NOT NULL ` +
      `AND dst.file_path IS NOT NULL ` +
      `AND src.file_path != dst.file_path`;
    const rows = db.prepare(sql).all(...chunk);
    for (const row of rows) {
      const srcRel = normalizeRelPosix(row?.src_path, projectRootAbs);
      const dstRel = normalizeRelPosix(row?.dst_path, projectRootAbs);
      if (!srcRel || !dstRel) continue;
      if (toPathKey(srcRel) === toPathKey(dstRel)) continue;
      out.push({ srcRel, dstRel });
    }
  }
  return out;
}

function parseIndexedFileSize(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return Number.NaN;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : Number.NaN;
}

function isFileFreshOnDisk(relPosix, projectRootAbs, fileMetaByKey, projectRootReal) {
  const meta = fileMetaByKey.get(toPathKey(relPosix));
  if (!meta) return false;
  if (!Number.isFinite(meta.size) || meta.size < 0) return false;
  if (!Number.isFinite(meta.modifiedAtMs) || meta.modifiedAtMs <= 0) return false;
  try {
    const fullPath = join(projectRootAbs, relPosix);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const realFile = realpathSync(fullPath);
    const relReal = relative(projectRootReal, realFile).replace(/\\/g, '/');
    if (!relReal || relReal === '..' || relReal.startsWith('../') || isAbsolute(relReal) || /^[A-Za-z]:\//.test(relReal)) {
      return false;
    }
    if (meta.size !== st.size) return false;
    return Math.abs(st.mtimeMs - meta.modifiedAtMs) <= MTIME_TOLERANCE_MS;
  } catch {
    return false;
  }
}

/**
 * 只读查询指定目标文件的反向依赖图与索引新鲜度
 *
 * @param {string} workspaceRoot 工作区根目录
 * @param {string[]} targetFiles 目标文件列表（相对或绝对路径）
 * @param {{ maxHops?: number, maxFanoutFiles?: number }} opts
 */
export function queryCodegraphDependencies(
  workspaceRoot,
  targetFiles = [],
  { maxHops = 2, maxFanoutFiles = 200 } = {}
) {
  const cleanRoot = String(workspaceRoot || '').trim();
  if (!cleanRoot) {
    return emptyDependencyResult('invalid_workspace');
  }

  const detected = detectCodegraphWorkspace([cleanRoot]);
  if (!detected?.found || !detected.dbPath) {
    return emptyDependencyResult('no_index');
  }

  const projectRootAbs = resolve(detected.projectPath);
  const workspaceAbs = resolve(cleanRoot);
  const hopLimit = Math.max(1, Math.min(4, Math.floor(Number(maxHops) || 1)));
  const fanoutLimit = Math.max(1, Math.floor(Number(maxFanoutFiles) || 200));

  let db = null;
  try {
    db = new DatabaseSync(detected.dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0;');

    // 1. 读取 files 表建立索引全集与路径映射
    const fileMetaByKey = new Map();
    const rawPathsByKey = new Map();
    const addRawPath = (key, raw) => {
      if (!rawPathsByKey.has(key)) rawPathsByKey.set(key, new Set());
      rawPathsByKey.get(key).add(raw);
    };

    const fileRows = db.prepare('SELECT path, size, modified_at FROM files').all();
    const indexedCanonicalByKey = new Map();
    for (const row of fileRows) {
      const raw = String(row?.path || '');
      const rel = normalizeRelPosix(raw, projectRootAbs);
      if (!rel) continue;
      const key = toPathKey(rel);
      addRawPath(key, raw);
      if (!indexedCanonicalByKey.has(key)) {
        indexedCanonicalByKey.set(key, rel);
      }
      if (!fileMetaByKey.has(key)) {
        fileMetaByKey.set(key, {
          rel,
          size: parseIndexedFileSize(row?.size),
          modifiedAtMs: normalizeModifiedAtMs(row?.modified_at)
        });
      }
    }

    // 同步收集 nodes.file_path 的原始路径格式（兼容库中 files 与 nodes 路径格式或大小写不一致的情况）
    const nodePathRows = db.prepare('SELECT DISTINCT file_path FROM nodes WHERE file_path IS NOT NULL').all();
    for (const row of nodePathRows) {
      const raw = String(row?.file_path || '');
      const rel = normalizeRelPosix(raw, projectRootAbs);
      if (!rel) continue;
      const key = toPathKey(rel);
      addRawPath(key, raw);
      if (!indexedCanonicalByKey.has(key)) {
        indexedCanonicalByKey.set(key, rel);
      }
    }

    const indexedFiles = [...new Set([...fileMetaByKey.values()].map((m) => m.rel))].sort();

    // 2. 规范化目标文件清单（兼容相对于子目录 workspaceRoot 或项目根 projectRoot 的输入）
    const targetList = [];
    const targetKeySet = new Set();
    const isSubdirWorkspace = toPathKey(workspaceAbs.replace(/\\/g, '/')) !== toPathKey(projectRootAbs.replace(/\\/g, '/'));
    for (const rawTarget of (Array.isArray(targetFiles) ? targetFiles : [])) {
      const rawText = String(rawTarget || '').trim();
      if (!rawText) continue;
      let rel = normalizeRelPosix(rawText, projectRootAbs);
      if (isSubdirWorkspace && !isAbsolute(rawText) && !/^[A-Za-z]:[\\/]/.test(rawText)) {
        const directKey = rel ? toPathKey(rel) : '';
        if (!directKey || (!indexedCanonicalByKey.has(directKey) && !rawPathsByKey.has(directKey))) {
          const fromWorkspace = normalizeRelPosix(resolve(workspaceAbs, rawText), projectRootAbs);
          if (fromWorkspace) rel = fromWorkspace;
        }
      }
      if (!rel) continue;
      const key = toPathKey(rel);
      if (targetKeySet.has(key)) continue;
      targetKeySet.add(key);
      const canonical = indexedCanonicalByKey.get(key) || rel;
      targetList.push({ rel: canonical, key });
    }

    const reverseDepsByFile = {};
    const depsMapByTargetKey = new Map();
    for (const t of targetList) {
      reverseDepsByFile[t.rel] = [];
      depsMapByTargetKey.set(t.key, new Map()); // depKey -> depRel
    }

    // 3. 逐跳展开反向依赖（含 barrel 入口文件在 maxHops === 1 时自动穿透第 2 跳）
    const globalDiscoveredKeys = new Set();
    let truncated = false;

    // 维护当前前沿节点归属：frontierKey -> Set<originTargetKey>
    let frontierOrigins = new Map();
    const visitedPerTarget = new Map(); // targetKey -> Set<visitedKey>
    for (const t of targetList) {
      visitedPerTarget.set(t.key, new Set([t.key]));
      frontierOrigins.set(t.key, new Set([t.key]));
    }

    const maxExpansionHops = Math.max(hopLimit, 2);
    for (let hop = 1; hop <= maxExpansionHops && frontierOrigins.size > 0 && !truncated; hop += 1) {
      const rawLookup = new Set();
      for (const fKey of frontierOrigins.keys()) {
        const rawSet = rawPathsByKey.get(fKey);
        if (rawSet) {
          for (const rp of rawSet) rawLookup.add(rp);
        }
      }
      if (rawLookup.size === 0) break;

      const edges = queryDirectReverseEdges(db, [...rawLookup], projectRootAbs)
        .sort((a, b) => a.dstRel.localeCompare(b.dstRel) || a.srcRel.localeCompare(b.srcRel));
      const nextFrontier = new Map();

      for (const { srcRel, dstRel } of edges) {
        const dstKey = toPathKey(dstRel);
        const srcKey = toPathKey(srcRel);
        const origins = frontierOrigins.get(dstKey);
        if (!origins || origins.size === 0) continue;

        const canonicalSrc = indexedCanonicalByKey.get(srcKey) || srcRel;
        for (const originKey of origins) {
          const visited = visitedPerTarget.get(originKey);
          if (!visited || visited.has(srcKey)) continue;

          if (!globalDiscoveredKeys.has(srcKey) && globalDiscoveredKeys.size >= fanoutLimit) {
            truncated = true;
            break;
          }

          visited.add(srcKey);
          globalDiscoveredKeys.add(srcKey);
          depsMapByTargetKey.get(originKey).set(srcKey, canonicalSrc);

          const shouldExpandNext = hop < hopLimit || (hop === 1 && isBarrelFile(canonicalSrc));
          if (shouldExpandNext) {
            if (!nextFrontier.has(srcKey)) nextFrontier.set(srcKey, new Set());
            nextFrontier.get(srcKey).add(originKey);
          }
        }
        if (truncated) break;
      }

      frontierOrigins = nextFrontier;
    }

    // 4. 组装结果并核对目标与候选涉及文件的磁盘新鲜度
    const candidateFilesByKey = new Map();
    for (const t of targetList) {
      candidateFilesByKey.set(t.key, t.rel);
      const deps = [...depsMapByTargetKey.get(t.key).values()].sort();
      reverseDepsByFile[t.rel] = deps;
      for (const d of deps) {
        candidateFilesByKey.set(toPathKey(d), d);
      }
    }

    let projectRootReal = projectRootAbs;
    try {
      projectRootReal = realpathSync(projectRootAbs);
    } catch {
      projectRootReal = projectRootAbs;
    }

    const freshFiles = [];
    const staleFiles = [];
    for (const rel of [...candidateFilesByKey.values()].sort()) {
      if (isFileFreshOnDisk(rel, projectRootAbs, fileMetaByKey, projectRootReal)) {
        freshFiles.push(rel);
      } else {
        staleFiles.push(rel);
      }
    }

    return {
      available: true,
      reason: 'ok',
      dbPath: detected.dbPath,
      reverseDepsByFile,
      indexedFiles,
      freshFiles,
      staleFiles,
      truncated
    };
  } catch (err) {
    return emptyDependencyResult(err?.code || 'query_failed', detected.dbPath);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

// =========================================================================
// 跨切片写范围匹配与隐式耦合预警（纯计算，零循环依赖）
// =========================================================================

function normalizeScopePath(rawPath) {
  let p = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!p) return '';
  while (p.startsWith('./')) p = p.slice(2);
  while (p.includes('/./')) p = p.replace(/\/\.\//g, '/');
  p = p.replace(/\/+$/, '');
  if (p === '.' || p === '') return '.';
  return p;
}

function isGlobPattern(str) {
  return /[*?[{]/.test(str);
}

const MAX_BRACE_DEPTH = 4;
const MAX_BRACE_VARIANTS = 64;

function findMatchingBracket(seg, startIdx) {
  let i = startIdx + 1;
  if (i < seg.length && (seg[i] === '!' || seg[i] === '^')) i += 1;
  if (i < seg.length && seg[i] === ']') i += 1;
  for (; i < seg.length; i += 1) {
    if (seg[i] === ']') return i;
  }
  return -1;
}

function findMatchingBrace(seg, startIdx) {
  let depth = 0;
  for (let i = startIdx; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '[') {
      const closeBracket = findMatchingBracket(seg, i);
      if (closeBracket > i) {
        i = closeBracket;
        continue;
      }
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelBraceAlternatives(content) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '[') {
      const closeBracket = findMatchingBracket(content, i);
      if (closeBracket > i) {
        current += content.slice(i, closeBracket + 1);
        i = closeBracket;
        continue;
      }
      current += ch;
    } else if (ch === '{') {
      depth += 1;
      current += ch;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function expandBracePatterns(seg, depth = 0) {
  if (depth >= MAX_BRACE_DEPTH) return [seg];

  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '[') {
      const closeBracket = findMatchingBracket(seg, i);
      if (closeBracket > i) {
        i = closeBracket;
      }
      continue;
    }
    if (ch !== '{') continue;

    const closeIdx = findMatchingBrace(seg, i);
    if (closeIdx <= i) continue;

    const alts = splitTopLevelBraceAlternatives(seg.slice(i + 1, closeIdx));
    if (alts.length < 2) continue;

    const prefix = seg.slice(0, i);
    const suffix = seg.slice(closeIdx + 1);
    const expanded = [];
    for (const alt of alts) {
      const subVariants = expandBracePatterns(`${prefix}${alt}${suffix}`, depth + 1);
      if (expanded.length + subVariants.length > MAX_BRACE_VARIANTS) {
        return [seg];
      }
      for (const item of subVariants) expanded.push(item);
    }
    return expanded;
  }

  return [seg];
}

function tokenizeGlobPattern(lowerPat) {
  const tokens = [];
  for (let i = 0; i < lowerPat.length; i += 1) {
    const ch = lowerPat[i];
    if (ch === '*') {
      if (tokens.length === 0 || tokens[tokens.length - 1].type !== 'star') {
        tokens.push({ type: 'star' });
      }
    } else if (ch === '?') {
      tokens.push({ type: 'any' });
    } else if (ch === '[') {
      const closeIdx = findMatchingBracket(lowerPat, i);
      if (closeIdx > i + 1) {
        const content = lowerPat.slice(i + 1, closeIdx);
        let negate = false;
        let idx = 0;
        if (content[0] === '!' || content[0] === '^') {
          negate = true;
          idx = 1;
        }
        if (idx < content.length) {
          const chars = new Set();
          const ranges = [];
          if (content[idx] === ']') {
            chars.add(']');
            idx += 1;
          }
          while (idx < content.length) {
            if (idx + 2 < content.length && content[idx + 1] === '-') {
              const lo = content.charCodeAt(idx);
              const hi = content.charCodeAt(idx + 2);
              if (lo <= hi) {
                ranges.push([lo, hi]);
              } else {
                chars.add(content[idx]);
                chars.add('-');
                chars.add(content[idx + 2]);
              }
              idx += 3;
            } else {
              chars.add(content[idx]);
              idx += 1;
            }
          }
          tokens.push({ type: 'class', negate, chars, ranges });
          i = closeIdx;
          continue;
        }
      }
      tokens.push({ type: 'lit', ch: '[' });
    } else {
      tokens.push({ type: 'lit', ch });
    }
  }
  return tokens;
}

function matchGlobTokensDp(tokens, lowerLit) {
  const T = tokens.length;
  const L = lowerLit.length;
  const stride = L + 1;
  const dp = new Uint8Array((T + 1) * stride);
  dp[0] = 1;

  for (let ti = 0; ti < T; ti += 1) {
    const tok = tokens[ti];
    const row = ti * stride;
    const nextRow = (ti + 1) * stride;
    if (tok.type === 'star') {
      let seen = false;
      for (let li = 0; li <= L; li += 1) {
        if (dp[row + li]) seen = true;
        if (seen) dp[nextRow + li] = 1;
      }
      continue;
    }
    for (let li = 0; li < L; li += 1) {
      if (!dp[row + li]) continue;
      const ch = lowerLit[li];
      if (tok.type === 'any') {
        dp[nextRow + li + 1] = 1;
      } else if (tok.type === 'lit') {
        if (ch === tok.ch) dp[nextRow + li + 1] = 1;
      } else {
        let hit = tok.chars.has(ch);
        if (!hit && tok.ranges.length > 0) {
          const code = ch.charCodeAt(0);
          for (let r = 0; r < tok.ranges.length; r += 1) {
            if (code >= tok.ranges[r][0] && code <= tok.ranges[r][1]) {
              hit = true;
              break;
            }
          }
        }
        if (tok.negate ? !hit : hit) {
          dp[nextRow + li + 1] = 1;
        }
      }
    }
  }

  return dp[T * stride + L] === 1;
}

function scopeSegmentMatchesLiteral(scopeSeg, literalSeg) {
  const s = String(scopeSeg || '');
  const l = String(literalSeg || '');
  const lowerS = s.toLowerCase();
  const lowerL = l.toLowerCase();
  if (lowerS === lowerL) return true;
  if (lowerS === '*') return true;
  if (!isGlobPattern(lowerS)) return false;

  const variants = expandBracePatterns(lowerS);
  for (const variant of variants) {
    if (matchGlobTokensDp(tokenizeGlobPattern(variant), lowerL)) {
      return true;
    }
  }
  return false;
}

function parseScopeForMatch(rawPath) {
  const raw = String(rawPath || '').trim().replace(/\\/g, '/');
  const trailingSlash = /\/+$/.test(raw);
  const norm = normalizeScopePath(raw);
  if (!norm) return null;
  if (norm === '.' || norm === '*' || norm === '**') {
    return { wildcardAll: true, isDirLike: true, segments: [] };
  }
  const segments = norm.split('/').filter(Boolean);
  const lastSeg = segments[segments.length - 1] || '';
  const hasExt = /\.[a-z0-9_-]+$/i.test(lastSeg) && !lastSeg.startsWith('.');
  const isDirLike = trailingSlash || lastSeg === '**' || (!isGlobPattern(lastSeg) && !hasExt);
  return { wildcardAll: false, isDirLike, segments };
}

function scopeMatchesLiteralSegments(scopeSegs, idxA, scopeIsDirLike, literalSegs, idxB, memo) {
  const key = `${idxA}:${idxB}`;
  if (memo.has(key)) return memo.get(key);
  memo.set(key, false);

  const endA = idxA >= scopeSegs.length;
  const endB = idxB >= literalSegs.length;
  if (endA && endB) {
    memo.set(key, true);
    return true;
  }
  if (endA) {
    memo.set(key, scopeIsDirLike);
    return scopeIsDirLike;
  }
  if (endB) {
    const res = scopeSegs.slice(idxA).every((s) => s === '**');
    memo.set(key, res);
    return res;
  }

  const a = scopeSegs[idxA];
  let res = false;
  if (a === '**') {
    res =
      scopeMatchesLiteralSegments(scopeSegs, idxA + 1, scopeIsDirLike, literalSegs, idxB, memo) ||
      scopeMatchesLiteralSegments(scopeSegs, idxA, scopeIsDirLike, literalSegs, idxB + 1, memo);
  } else if (scopeSegmentMatchesLiteral(a, literalSegs[idxB])) {
    res = scopeMatchesLiteralSegments(scopeSegs, idxA + 1, scopeIsDirLike, literalSegs, idxB + 1, memo);
  }

  memo.set(key, res);
  return res;
}

function matchesWriteScopes(relPosix, scopes) {
  const norm = normalizeScopePath(relPosix);
  if (!norm || norm === '.') return false;
  const pathSegs = norm.split('/').filter(Boolean);
  for (const rawScope of (Array.isArray(scopes) ? scopes : [])) {
    const sp = parseScopeForMatch(rawScope);
    if (!sp) continue;
    if (sp.wildcardAll) return true;
    if (scopeMatchesLiteralSegments(sp.segments, 0, sp.isDirLike, pathSegs, 0, new Map())) {
      return true;
    }
  }
  return false;
}

function buildDeclaredDependencyAdj(graph) {
  const { phasesById, slicesById, contractProducers, allSlices } = graph;
  const adj = new Map();
  const ensure = (key) => {
    if (!adj.has(key)) adj.set(key, new Set());
    return adj.get(key);
  };

  for (const [cid, producers] of contractProducers.entries()) {
    const deps = ensure(`contract:${cid}`);
    for (const prod of producers) {
      if (prod.type === 'slice') deps.add(`slice:${prod.id}`);
      else deps.add(`freeze:${prod.phaseId}`);
    }
  }

  for (const [pid, meta] of phasesById.entries()) {
    const deps = ensure(`phase:${pid}`);
    for (const sid of meta.sliceIds) deps.add(`slice:${sid}`);
    for (const rawReq of (Array.isArray(meta.phase.requires) ? meta.phase.requires : [])) {
      const parsed = parseRequirementToken(rawReq);
      if (!parsed) continue;
      if (parsed.kind === 'contract') deps.add(`contract:${parsed.target}`);
      else if (parsed.kind === 'accepted') deps.add(`slice:${parsed.target}`);
      else if (parsed.kind === 'landed') deps.add(`phase:${parsed.target}`);
    }
  }

  for (const { slice, phase } of allSlices) {
    const deps = ensure(`slice:${slice.id}`);
    for (const depId of (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])) {
      if (slicesById.has(depId)) deps.add(`slice:${depId}`);
    }
    const inheritedPhaseReqs = slice.kind !== 'freeze' && Array.isArray(phase?.requires) ? phase.requires : [];
    for (const rawReq of [...(Array.isArray(slice.requires) ? slice.requires : []), ...inheritedPhaseReqs]) {
      const parsed = parseRequirementToken(rawReq);
      if (!parsed) continue;
      if (parsed.kind === 'contract' && contractProducers.has(parsed.target)) deps.add(`contract:${parsed.target}`);
      else if (parsed.kind === 'accepted' && slicesById.has(parsed.target)) deps.add(`slice:${parsed.target}`);
      else if (parsed.kind === 'landed' && phasesById.has(parsed.target)) deps.add(`phase:${parsed.target}`);
    }
  }

  return adj;
}

function isDependencyReachable(adj, startNode, targetNode) {
  if (startNode === targetNode) return true;
  const visited = new Set([startNode]);
  const queue = [startNode];
  for (let i = 0; i < queue.length; i += 1) {
    const next = adj.get(queue[i]);
    if (!next) continue;
    for (const n of next) {
      if (n === targetNode) return true;
      if (!visited.has(n)) {
        visited.add(n);
        queue.push(n);
      }
    }
  }
  return false;
}

/**
 * 结合 CodeGraph 反向依赖图，检测蓝图中「切片 B 写范围文件依赖切片 A 写范围文件，
 * 但 B 未在 dependsOn / requires 中声明依赖 A 或其产出契约」的跨切片隐式耦合预警（纯提示，无索引返回 []）
 */
export function detectCrossSliceImplicitCoupling(bp, depGraph) {
  if (!bp || typeof bp !== 'object' || !Array.isArray(bp.phases)) return [];
  if (!depGraph || depGraph.available !== true || !depGraph.reverseDepsByFile || typeof depGraph.reverseDepsByFile !== 'object') {
    return [];
  }

  const graph = collectBlueprintGraph(bp);
  if (graph.allSlices.length < 2) return [];

  const adj = buildDeclaredDependencyAdj(graph);
  const warningsByPair = new Map();

  for (const [rawTargetFile, depList] of Object.entries(depGraph.reverseDepsByFile)) {
    const targetFile = normalizeScopePath(rawTargetFile);
    if (!targetFile || targetFile === '.' || !Array.isArray(depList) || depList.length === 0) continue;

    const providerSlices = graph.allSlices.filter((entry) => matchesWriteScopes(targetFile, entry.slice.writeScopes));
    if (providerSlices.length === 0) continue;

    for (const rawConsumerFile of depList) {
      const consumerFile = normalizeScopePath(rawConsumerFile);
      if (!consumerFile || consumerFile === '.' || toPathKey(consumerFile) === toPathKey(targetFile)) continue;

      const consumerSlices = graph.allSlices.filter((entry) => matchesWriteScopes(consumerFile, entry.slice.writeScopes));
      if (consumerSlices.length === 0) continue;

      for (const sliceB of consumerSlices) {
        for (const sliceA of providerSlices) {
          if (sliceB.slice.id === sliceA.slice.id) continue;
          if (isDependencyReachable(adj, `slice:${sliceB.slice.id}`, `slice:${sliceA.slice.id}`)) {
            continue;
          }

          const pairKey = `${sliceB.slice.id}=>${sliceA.slice.id}`;
          let record = warningsByPair.get(pairKey);
          if (!record) {
            const contractsA = Array.isArray(sliceA.slice.producesContracts)
              ? sliceA.slice.producesContracts.map((c) => String(c || '').trim()).filter(Boolean)
              : [];
            const suggestion = contractsA.length > 0
              ? `建议为 ${sliceB.slice.id} 补充 requires: ["contract:${contractsA[0]}"] 或 dependsOn: ["${sliceA.slice.id}"]`
              : `建议为 ${sliceB.slice.id} 补充 dependsOn: ["${sliceA.slice.id}"]`;
            record = {
              fromSliceId: sliceB.slice.id,
              fromPhaseId: sliceB.phaseId,
              toSliceId: sliceA.slice.id,
              toPhaseId: sliceA.phaseId,
              toContracts: contractsA,
              edges: [],
              _edgeSeen: new Set(),
              suggestion,
              message: ''
            };
            warningsByPair.set(pairKey, record);
          }

          const edgeKey = `${toPathKey(consumerFile)}=>${toPathKey(targetFile)}`;
          if (!record._edgeSeen.has(edgeKey)) {
            record._edgeSeen.add(edgeKey);
            record.edges.push({ consumerFile, targetFile });
          }
        }
      }
    }
  }

  return [...warningsByPair.values()]
    .map(({ _edgeSeen, ...item }) => {
      item.edges.sort((a, b) =>
        a.consumerFile.localeCompare(b.consumerFile) || a.targetFile.localeCompare(b.targetFile)
      );
      const first = item.edges[0];
      const extra = item.edges.length > 1 ? ` 等 ${item.edges.length} 处文件依赖` : '';
      return {
        ...item,
        message: `切片 ${item.fromSliceId} 写范围内的 ${first.consumerFile} 依赖切片 ${item.toSliceId} 写范围内的 ${first.targetFile}${extra}，但未在 dependsOn/requires 中声明依赖`
      };
    })
    .sort((a, b) => a.fromSliceId.localeCompare(b.fromSliceId) || a.toSliceId.localeCompare(b.toSliceId));
}
