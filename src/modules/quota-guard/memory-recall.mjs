/**
 * 天工（TianGong）通道 F：项目记忆精准召回引擎（PreInvocation）
 *
 * 硬边界与设计原则：
 * - 零第三方依赖，严格禁引演进数据库存储模块，仅通过 stat mtimeNs:size:ino 缓存只读轻量 JSON 索引
 * - 仅顶层主会话生效（!isChild），受 evolution.enabled && evolution.memoryRecallEnabled 与 #skip-memory 控制
 * - 静默模式（isSilentActive）不影响召回，因召回属低噪音辅助上下文而非阻断门禁
 * - 三类信号互不排斥：报错签名直击（100）> 路径直击（60..80）> 首轮关键词（10 + 5*命中数，>=2 命中）
 * - 单会话每条记忆最多召回 1 次（${conversationId}::memoryRecall 追加合并去重）
 * - 8ms 硬预算熔断与全链路 Fail-Open，任何异常绝不阻断宿主会话
 */

import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, posix as posixPath, relative, resolve } from 'node:path';
import { readFileSyncWithRetry } from '../../core/atomic-fs.mjs';
import { resolveWorkspaceHintFromPayload } from '../../core/blueprint.mjs';
import { ERROR_SIGNAL_RE, computeErrorFingerprint } from '../../core/error-fingerprint.mjs';
import {
  EVOLUTION_SCHEMA_VERSION,
  MAX_INDEX_GUIDANCE_CHARS,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES
} from '../../core/evolution-contract.mjs';
import { appendPendingSignal, resolvePluginDataDir } from '../../core/friction-log.mjs';
import { matchGlob, normalizeGlobSegments, normalizeSlashes } from '../../core/path-glob.mjs';
import { getStateKey, updateStateKey } from '../../core/state.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../../core/workspace-key.mjs';
import { hasEscapeHatch } from './escape-hatch.mjs';
import { resolvePolicyWorkspaceRoot } from './helpers.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  readTranscriptTailEntries,
  resolveTranscriptPath
} from './live-verification-guard.mjs';
import { extractMatchedPathsFromToolCall } from './on-demand-inject.mjs';

const DEFAULT_RECALL_BUDGET_MS = 8;
const DEFAULT_MAX_CHARS = 350;
const DEFAULT_MAX_PER_TURN = 2;
const MAX_RECALL_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_INDEX_CACHE_ENTRIES = 256;
const MAX_ERROR_LINES_PER_GENERIC = 64;
const MAX_COLLECTED_TOOL_PATHS = 64;

const HEADER_PREFIX_RE = /^(?:Created At|Completed At):\s*[^\r\n]*\r?\n?/gim;

// 进程内 memory-index.json 读缓存（键为规范路径，值为 { stamp, value }）
const memoryIndexCache = new Map();

function sanitizeWorkspaceSegment(wsHash) {
  const raw = String(wsHash ?? '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('..') || /[\\/:*?"<>|\x00]/.test(raw)) {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || 'default';
  }
  return raw;
}

function safeTruncateChars(text, maxChars) {
  const str = String(text ?? '');
  if (maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  let end = maxChars;
  if (end > 0 && end < str.length) {
    const prev = str.charCodeAt(end - 1);
    const curr = str.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1;
    }
  }
  return str.slice(0, Math.max(0, end)).trimEnd();
}

function normalizeStringList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const clean = String(item ?? '').trim();
    if (clean) out.push(clean);
  }
  return out;
}

function parseEntryId(rawId) {
  if (rawId === null || rawId === undefined) return '';
  if (typeof rawId === 'number') {
    return Number.isFinite(rawId) && rawId > 0 ? Math.trunc(rawId) : '';
  }
  const text = String(rawId).trim();
  if (!text) return '';
  const num = Number(text);
  if (Number.isInteger(num) && num > 0 && String(num) === text) {
    return num;
  }
  return text;
}

function setMemoryIndexCacheEntry(filePath, entry) {
  if (!memoryIndexCache.has(filePath) && memoryIndexCache.size >= MAX_INDEX_CACHE_ENTRIES) {
    const oldestKey = memoryIndexCache.keys().next().value;
    if (oldestKey !== undefined) memoryIndexCache.delete(oldestKey);
  }
  memoryIndexCache.set(filePath, entry);
}

function cloneMemoryIndex(index) {
  if (!index || typeof index !== 'object') return null;
  return {
    schemaVersion: Number(index.schemaVersion || EVOLUTION_SCHEMA_VERSION),
    generatedMs: Number(index.generatedMs || 0),
    workspaceHash: String(index.workspaceHash || ''),
    entries: Array.isArray(index.entries)
      ? index.entries.map((e) => ({
          id: e.id,
          scope: String(e.scope || ''),
          stackTag: String(e.stackTag || ''),
          title: String(e.title || ''),
          guidance: String(e.guidance || ''),
          pathGlobs: Array.isArray(e.pathGlobs) ? [...e.pathGlobs] : [],
          errorHashes: Array.isArray(e.errorHashes) ? [...e.errorHashes] : [],
          keywords: Array.isArray(e.keywords) ? [...e.keywords] : [],
          lastHitMs: Number(e.lastHitMs || 0)
        }))
      : []
  };
}

/**
 * 获取工作区记忆索引文件路径：${PLUGIN_DATA}/projects/<workspaceHash>/memory-index.json
 */
export function getMemoryIndexPathForHook(wsHash, opts = {}) {
  const baseDir = resolvePluginDataDir(opts);
  const safeWs = sanitizeWorkspaceSegment(wsHash);
  return join(baseDir, 'projects', safeWs, 'memory-index.json');
}

/**
 * 清空 Hook 侧记忆索引进程内缓存（供单元测试隔离验证）
 */
export function clearMemoryIndexHookCache() {
  memoryIndexCache.clear();
}

/**
 * Hook 侧轻量只读记忆索引加载器：
 * - 带 statSync({ bigint: true }) 的 mtimeNs:size:ino 进程内缓存
 * - 严格拒绝 UTF-8 BOM、超限（> MAX_MEMORY_INDEX_BYTES * 2）、非法 JSON 或版本不匹配
 * - 缺失或损坏一律 Fail-Open 返回 null
 */
export function readMemoryIndexForHook(wsHash, opts = {}) {
  try {
    const cleanWs = String(wsHash ?? '').trim();
    if (!cleanWs) return null;

    const indexPath = getMemoryIndexPathForHook(cleanWs, opts);
    let st;
    try {
      st = statSync(indexPath, { bigint: true });
    } catch {
      memoryIndexCache.delete(indexPath);
      return null;
    }

    if (!st.isFile() || st.size <= 0n || st.size > BigInt(MAX_MEMORY_INDEX_BYTES * 2)) {
      memoryIndexCache.delete(indexPath);
      return null;
    }

    const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const cached = memoryIndexCache.get(indexPath);
    if (cached && cached.stamp === stamp) {
      return cloneMemoryIndex(cached.value);
    }

    let buf;
    try {
      buf = readFileSyncWithRetry(indexPath, { encoding: null });
    } catch {
      return null;
    }

    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_MEMORY_INDEX_BYTES * 2) {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }

    // 严格拒绝带 UTF-8 BOM 的索引文件
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }

    let parsed;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Number(parsed.schemaVersion) !== EVOLUTION_SCHEMA_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }

    const entries = [];
    for (const rawEntry of parsed.entries) {
      if (entries.length >= MAX_MEMORY_INDEX_ENTRIES) break;
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
      const id = parseEntryId(rawEntry.id);
      if (!id) continue;
      entries.push({
        id,
        scope: String(rawEntry.scope || ''),
        stackTag: String(rawEntry.stackTag || ''),
        title: String(rawEntry.title || ''),
        guidance: String(rawEntry.guidance || ''),
        pathGlobs: normalizeStringList(rawEntry.pathGlobs),
        errorHashes: normalizeStringList(rawEntry.errorHashes).map((h) => h.toLowerCase()),
        keywords: normalizeStringList(rawEntry.keywords),
        lastHitMs: Number.isFinite(Number(rawEntry.lastHitMs)) ? Number(rawEntry.lastHitMs) : 0
      });
    }

    const normalized = {
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      generatedMs: Number(parsed.generatedMs || 0),
      workspaceHash: String(parsed.workspaceHash || ''),
      entries
    };

    setMemoryIndexCacheEntry(indexPath, { stamp, value: normalized });
    return cloneMemoryIndex(normalized);
  } catch {
    return null;
  }
}

function resolveWorkspaceInfo(payload, ctx) {
  const rawCandidates = [];
  const pushRaw = (val) => {
    const clean = String(val || '').trim();
    if (clean) rawCandidates.push(clean);
  };

  pushRaw(ctx?.workspaceRoot);
  pushRaw(resolvePolicyWorkspaceRoot(payload));
  pushRaw(resolveWorkspaceHintFromPayload(payload));
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) pushRaw(p);
  }
  pushRaw(payload?.workspaceRoot);
  pushRaw(payload?.cwd);

  const primaryRoot = rawCandidates[0] || '';
  let wsHash = '';
  if (primaryRoot) {
    try {
      wsHash = workspaceHash(primaryRoot, { requireExists: false });
    } catch {
      wsHash = '';
    }
  }
  if (!wsHash && typeof payload?.workspaceHash === 'string' && payload.workspaceHash.trim()) {
    wsHash = payload.workspaceHash.trim();
  }

  const roots = [];
  const seen = new Set();
  const addRoot = (rootPath) => {
    const clean = String(rootPath || '').trim();
    if (!clean) return;
    const key = clean.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(clean);
  };

  for (const rawRoot of rawCandidates) {
    try {
      addRoot(resolve(rawRoot));
    } catch {
      // 忽略无效路径
    }
    try {
      addRoot(normalizeWorkspaceRoot(rawRoot, { collapseWorktree: false, requireExists: false }));
    } catch {
      // 忽略无效路径
    }
    try {
      addRoot(normalizeWorkspaceRoot(rawRoot, { collapseWorktree: true, requireExists: false }));
    } catch {
      // 忽略无效路径
    }
    if (roots.length >= 12) break;
  }

  return { wsHash, roots };
}

function sliceCurrentTurnEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  return lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
}

function toWorkspaceRelativePath(rawPath, candidateRoots) {
  const clean = String(rawPath || '').trim();
  if (!clean || clean.includes('\0')) return '';

  const looksAbs = isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith('/');
  if (!looksAbs) {
    if (/^[A-Za-z]:/.test(clean) || clean.startsWith('\\')) return '';
    const slashed = normalizeSlashes(clean);
    if (!slashed) return '';
    const normRel = posixPath.normalize(slashed).replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (!normRel || normRel === '.' || normRel === '..' || normRel.startsWith('../') || normRel.startsWith('/')) {
      return '';
    }
    return normRel;
  }

  if (!Array.isArray(candidateRoots) || candidateRoots.length === 0) {
    return '';
  }

  let absPath;
  try {
    absPath = resolve(clean);
  } catch {
    return '';
  }

  const tryAgainstRoots = (targetAbs) => {
    for (const root of candidateRoots) {
      const rel = relative(root, targetAbs).replace(/\\/g, '/');
      if (rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)) {
        return normalizeSlashes(rel).replace(/\/+$/, '');
      }
    }
    return '';
  };

  const direct = tryAgainstRoots(absPath);
  if (direct) return direct;

  if (existsSync(absPath)) {
    try {
      const realAbs = realpathSync(absPath);
      return tryAgainstRoots(realAbs);
    } catch {
      return '';
    }
  }
  return '';
}

function collectTurnToolRelativePaths(turnEntries, candidateRoots) {
  const out = [];
  const seen = new Set();
  let pendingTruncatedBatchEdits = 0;

  const pushPath = (rawPath) => {
    if (out.length >= MAX_COLLECTED_TOOL_PATHS) return;
    const rel = toWorkspaceRelativePath(rawPath, candidateRoots);
    if (!rel) return;
    const key = rel.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(rel);
  };

  for (const entry of turnEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();

    if (
      pendingTruncatedBatchEdits > 0 &&
      typeUpper === 'GENERIC' &&
      typeof entry.content === 'string' &&
      entry.content.includes('Applied edits to ')
    ) {
      pendingTruncatedBatchEdits -= 1;
      for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
        pushPath(p);
      }
      continue;
    }

    if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    for (const tc of entry.tool_calls) {
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const res = extractMatchedPathsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input, () => true);
      if (res.hasTruncatedBatchEdit) pendingTruncatedBatchEdits += 1;
      for (const p of res.matched) {
        pushPath(p);
      }
    }
  }

  return out;
}

function computeGlobSpecificityBonus(globPattern) {
  const normPat = normalizeSlashes(globPattern).replace(/\/+$/, '');
  if (!normPat) return 0;
  const segs = normalizeGlobSegments(normPat);
  let bonus = 0;
  for (const seg of segs) {
    if (seg === '**') continue;
    bonus += (seg.includes('*') || seg.includes('?')) ? 3 : 4;
    if (bonus >= 20) return 20;
  }
  return bonus;
}

function collectErrorFingerprintsFromTurn(turnEntries) {
  const hashes = new Set();
  for (const entry of turnEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (String(entry.type || '').toUpperCase() !== 'GENERIC') continue;
    if (typeof entry.content !== 'string' || !entry.content) continue;
    if (!ERROR_SIGNAL_RE.test(entry.content)) continue;

    const rawFp = computeErrorFingerprint(entry.content);
    if (rawFp) hashes.add(rawFp);

    const withoutHeaders = entry.content.replace(HEADER_PREFIX_RE, '').trim();
    if (withoutHeaders && withoutHeaders !== entry.content && ERROR_SIGNAL_RE.test(withoutHeaders)) {
      const cleanFp = computeErrorFingerprint(withoutHeaders);
      if (cleanFp) hashes.add(cleanFp);
    }

    const lines = (withoutHeaders || entry.content).split(/\r?\n/);
    if (lines.length > 1) {
      let scanned = 0;
      for (const rawLine of lines) {
        if (scanned >= MAX_ERROR_LINES_PER_GENERIC) break;
        const line = rawLine.trim();
        if (!line) continue;
        scanned += 1;
        if (!ERROR_SIGNAL_RE.test(line)) continue;
        const lineFp = computeErrorFingerprint(line);
        if (lineFp) hashes.add(lineFp);
      }
    }
  }
  return hashes;
}

function compareEntryIdDesc(aId, bId) {
  const aNum = Number(aId);
  const bNum = Number(bId);
  if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
    return aNum - bNum;
  }
  return String(aId).localeCompare(String(bId));
}

function formatRecallEntry(entry) {
  const title = String(entry?.title || '').replace(/[\r\n]+/g, ' ').trim();
  const rawGuidance = String(entry?.guidance || '').replace(/[\r\n]+/g, ' ').trim();
  const guidance = safeTruncateChars(rawGuidance, MAX_INDEX_GUIDANCE_CHARS);
  if (!title && !guidance) return '';
  return `【项目记忆】${title}：${guidance}`;
}

function fitSingleRecallEntry(entry, maxChars) {
  if (maxChars <= 0) return '';
  const title = String(entry?.title || '').replace(/[\r\n]+/g, ' ').trim();
  const rawGuidance = String(entry?.guidance || '').replace(/[\r\n]+/g, ' ').trim();
  const guidance = safeTruncateChars(rawGuidance, MAX_INDEX_GUIDANCE_CHARS);
  const prefix = `【项目记忆】${title}：`;
  const full = `${prefix}${guidance}`;
  if (full.length <= maxChars) return full;
  if (prefix.length < maxChars - 1) {
    const remain = maxChars - prefix.length - 1;
    return `${prefix}${safeTruncateChars(guidance, remain)}…`;
  }
  if (maxChars >= 2) {
    return `${safeTruncateChars(full, maxChars - 1)}…`;
  }
  return safeTruncateChars(full, maxChars);
}

/**
 * 评估通道 F 项目记忆精准召回（供 PreInvocation 非低配额分支调用，全程 Fail-Open）
 */
export function evaluateMemoryRecall(payload, ctx, opts = {}) {
  try {
    const settings = ctx?.settings;
    const qg = settings?.modules?.quotaGuard;
    const evo = qg?.evolution;
    if (!settings?.enabled || !qg?.enabled || !evo?.enabled || !evo?.memoryRecallEnabled) {
      return {};
    }

    const conversationId = String(payload?.conversationId || '').trim();
    if (!conversationId) return {};

    const lastUserInput = String(payload?.lastUserInput || '');
    if (hasEscapeHatch(lastUserInput, '#skip-memory')) {
      return {};
    }

    // 宿主公共层级查询（可能首次冷读 state.vscdb）不计入通道 F 自身的 8ms 召回预算
    const hierarchy = typeof opts?.getHierarchy === 'function' ? opts.getHierarchy() : null;
    if (hierarchy?.self?.isChild) {
      return {};
    }

    const nowPerf = typeof opts?.nowPerf === 'function' ? opts.nowPerf : () => performance.now();
    const budgetRaw = Number(opts?.budgetMs);
    const budgetMs = Number.isFinite(budgetRaw) && budgetRaw >= 0 ? budgetRaw : DEFAULT_RECALL_BUDGET_MS;
    const t0 = nowPerf();
    const isOverBudget = () => {
      const elapsed = nowPerf() - t0;
      return !Number.isFinite(elapsed) || elapsed > budgetMs;
    };

    const dataDir = ctx?.dataDir;
    const appDataDir = ctx?.appDataDir;
    const now = Number.isFinite(Number(ctx?.now)) ? Number(ctx.now) : Date.now();
    const wsInfo = resolveWorkspaceInfo(payload, ctx);
    if (!wsInfo.wsHash) return {};

    const index = readMemoryIndexForHook(wsInfo.wsHash, { dataDir, appDataDir });
    if (!index || !Array.isArray(index.entries) || index.entries.length === 0) {
      return {};
    }

    if (isOverBudget()) return {};

    // 同会话每条记忆最多召回 1 次：先过滤已注入条目再打分，避免旧条目挤占每轮配额
    const recallStateKey = `${conversationId}::memoryRecall`;
    const prevState = getStateKey(recallStateKey, { dataDir, now });
    const recalledIds = new Set(
      (Array.isArray(prevState?.ids) ? prevState.ids : []).map((id) => String(id))
    );
    const candidates = index.entries.filter((entry) => !recalledIds.has(String(entry.id)));
    if (candidates.length === 0) return {};

    const rawInvNum = payload?.invocationNum;
    const invNum = (rawInvNum === null || rawInvNum === undefined || rawInvNum === '')
      ? NaN
      : Number(rawInvNum);

    const scoreMap = new Map();
    const ensureScoreRecord = (entry) => {
      const key = String(entry.id);
      let rec = scoreMap.get(key);
      if (!rec) {
        rec = { entry, errorScore: 0, pathScore: 0, keywordScore: 0 };
        scoreMap.set(key, rec);
      }
      return rec;
    };

    if (Number.isFinite(invNum) && invNum >= 1) {
      const needErrorCheck = candidates.some((e) => e.errorHashes.length > 0);
      const needPathCheck = candidates.some((e) => e.pathGlobs.length > 0);
      if (needErrorCheck || needPathCheck) {
        const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
        const turnEntries = transcriptPath
          ? sliceCurrentTurnEntries(readTranscriptTailEntries(transcriptPath, MAX_RECALL_TRANSCRIPT_TAIL_BYTES))
          : [];

        if (isOverBudget()) return {};

        if (turnEntries.length > 0) {
          // 1. 报错签名直击（优先级 100）
          if (needErrorCheck) {
            const turnErrorHashes = collectErrorFingerprintsFromTurn(turnEntries);
            if (turnErrorHashes.size > 0) {
              for (const entry of candidates) {
                if (entry.errorHashes.length === 0) continue;
                if (entry.errorHashes.some((h) => turnErrorHashes.has(h))) {
                  ensureScoreRecord(entry).errorScore = 100;
                }
              }
            }
          }

          // 2. 路径直击（优先级 60 + 按最细匹配 glob 段数加权上限 20）
          if (needPathCheck) {
            const relPaths = collectTurnToolRelativePaths(turnEntries, wsInfo.roots);
            if (relPaths.length > 0) {
              for (const entry of candidates) {
                if (entry.pathGlobs.length === 0) continue;
                let maxBonus = -1;
                for (const glob of entry.pathGlobs) {
                  for (const relPath of relPaths) {
                    if (matchGlob(glob, relPath)) {
                      const bonus = computeGlobSpecificityBonus(glob);
                      if (bonus > maxBonus) maxBonus = bonus;
                    }
                  }
                }
                if (maxBonus >= 0) {
                  ensureScoreRecord(entry).pathScore = 60 + maxBonus;
                }
              }
            }
          }
        }
      }
    } else if (invNum === 0 && lastUserInput.trim()) {
      // 3. 首轮关键词（优先级 10 + 5 * 命中数，命中 >= 2 个才入选）
      const lowerInput = lastUserInput.toLowerCase();
      for (const entry of candidates) {
        if (entry.keywords.length < 2) continue;
        const uniqueKeywords = new Set();
        for (const kw of entry.keywords) {
          const cleanKw = String(kw || '').trim().toLowerCase();
          if (cleanKw) uniqueKeywords.add(cleanKw);
        }
        if (uniqueKeywords.size < 2) continue;
        let hitCount = 0;
        for (const kw of uniqueKeywords) {
          if (lowerInput.includes(kw)) hitCount += 1;
        }
        if (hitCount >= 2) {
          ensureScoreRecord(entry).keywordScore = 10 + 5 * hitCount;
        }
      }
    }

    if (scoreMap.size === 0 || isOverBudget()) {
      return {};
    }

    const matched = [];
    for (const rec of scoreMap.values()) {
      const totalScore = rec.errorScore + rec.pathScore + rec.keywordScore;
      if (totalScore <= 0) continue;
      const primarySignal = rec.errorScore > 0
        ? 'error_signature'
        : (rec.pathScore > 0 ? 'path_glob' : 'keyword');
      matched.push({
        entry: rec.entry,
        totalScore,
        primarySignal
      });
    }

    if (matched.length === 0) return {};

    // 同分按 lastHitMs 降序，其次按 id 降序保证稳定输出
    matched.sort((a, b) =>
      (b.totalScore - a.totalScore) ||
      ((b.entry.lastHitMs || 0) - (a.entry.lastHitMs || 0)) ||
      compareEntryIdDesc(b.entry.id, a.entry.id)
    );

    const maxCharsRaw = Number(evo?.memoryRecallMaxChars);
    const maxChars = Number.isFinite(maxCharsRaw) && maxCharsRaw > 0
      ? Math.floor(maxCharsRaw)
      : DEFAULT_MAX_CHARS;
    const maxPerTurnRaw = Number(evo?.memoryRecallMaxPerTurn);
    const maxPerTurn = Number.isFinite(maxPerTurnRaw) && maxPerTurnRaw > 0
      ? Math.floor(maxPerTurnRaw)
      : DEFAULT_MAX_PER_TURN;

    const selected = [];
    const lines = [];
    let totalChars = 0;

    for (const item of matched) {
      if (selected.length >= maxPerTurn) break;
      let formatted = formatRecallEntry(item.entry);
      if (!formatted) continue;

      if (selected.length === 0) {
        if (formatted.length > maxChars) {
          formatted = fitSingleRecallEntry(item.entry, maxChars);
          if (!formatted) continue;
        }
        lines.push(formatted);
        selected.push(item);
        totalChars = formatted.length;
      } else {
        const needed = 2 + formatted.length;
        if (totalChars + needed <= maxChars) {
          lines.push(formatted);
          selected.push(item);
          totalChars += needed;
        }
      }
    }

    if (selected.length === 0 || isOverBudget()) {
      return {};
    }

    const injectedIds = selected.map((item) => item.entry.id);
    const injectedScores = selected.map((item) => item.totalScore);
    const primarySignal = selected[0].primarySignal;

    updateStateKey(recallStateKey, (existing) => {
      const prevIds = Array.isArray(existing?.ids) ? existing.ids : [];
      const seen = new Set(prevIds.map((id) => String(id)));
      const nextIds = prevIds.slice();
      for (const id of injectedIds) {
        const key = String(id);
        if (seen.has(key)) continue;
        seen.add(key);
        nextIds.push(id);
      }
      return {
        ids: nextIds,
        lastRecalledAt: now
      };
    }, { dataDir, now });

    appendPendingSignal({
      type: 'memory_hit',
      signalType: 'memory_hit',
      ids: injectedIds,
      conversationId,
      workspaceHash: wsInfo.wsHash,
      target: 'memory_recall',
      fingerprint: injectedIds.join(','),
      payload: {
        ids: injectedIds,
        scores: injectedScores
      },
      ts: now
    }, { dataDir });

    if (evo?.frictionCollectionEnabled !== false) {
      appendPendingSignal({
        type: 'inject',
        signalType: 'inject',
        channel: 'memory_recall',
        conversationId,
        workspaceHash: wsInfo.wsHash,
        target: 'memory_recall',
        fingerprint: `memory_recall:${primarySignal}`,
        payload: {
          channel: 'memory_recall',
          signal: primarySignal,
          ids: injectedIds
        },
        ts: now
      }, { dataDir });
    }

    const text = lines.join('\n\n');
    return {
      injectSteps: [
        {
          systemMessage: { systemMessage: text }
        }
      ]
    };
  } catch {
    return {};
  }
}
