/**
 * 天工（TianGong）主动演进挖掘、锚点防腐与提案落盘引擎（D2 / D3 / D4 / D5 / D6）
 * - 零第三方运行时依赖，严格使用 Node 内置模块与已有存储/契约/路径原语
 * - 全链路 Fail-Open，写库前校验 CLI 独占锁，模块级防重入
 * - UTF-8 无 BOM
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  sleepSyncMs,
  withFileLockSync
} from './atomic-fs.mjs';
import { getAntigravityRoot, readQuotaSamples } from './antigravity-db.mjs';
import { appendEvent } from './events.mjs';
import {
  ANCHOR_MATCH_PREFIX_CHARS,
  INBOX_TARGET_KINDS,
  MAX_ANCHOR_SNIPPET_CHARS,
  MAX_FULL_GUIDANCE_CHARS,
  MAX_HYGIENE_RULE_FILES,
  MAX_HYGIENE_RULE_MESSAGE_CHARS,
  MAX_HYGIENE_RULE_PATTERN_CHARS,
  MAX_MEMORY_ERROR_SIGNATURES,
  MAX_MEMORY_GLOBS,
  MAX_MEMORY_KEYWORDS,
  MAX_MEMORY_TITLE_CHARS,
  MAX_PROPOSAL_RATIONALE_CHARS,
  MAX_SKILL_DRAFT_BYTES,
  MAX_STACK_TAG_LEN
} from './evolution-contract.mjs';
import {
  checkExclusiveLockSkip,
  createInboxProposal,
  decideInboxProposal,
  getEvolutionDbPath,
  isExclusiveLockActive,
  listProjectMemories,
  openEvolutionDb,
  readMemoryIndex,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  upsertProjectMemory
} from './evolution-store.mjs';
import {
  extractToolCallsFromEntry,
  readTranscriptIncrementalChunk
} from './friction-collector.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { extractCommandProgram, isSafeConversationId } from './insights-contract.mjs';
import { resolveEffectivePolicy } from './project-policy.mjs';
import { resolveSafeLsOrigin } from './quota-sampler.mjs';
import { loadSettings } from './settings.mjs';
import {
  normalizeWorkspaceRoot,
  realpathWithNearestAncestor,
  workspaceHash as computeWorkspaceHash
} from './workspace-key.mjs';

export const EVOLVE_CONVERSATION_TAG = 'tiangong-evolve';
export const EVOLVE_SUGGEST_THRESHOLD = 20;
const SEMANTIC_EVOLVE_COOLDOWN_MS = 60 * 1000;
const SEMANTIC_EVOLVE_LIST_TIMEOUT_MS = 4000;
const SEMANTIC_EVOLVE_CREATE_TIMEOUT_MS = 10000;

const semanticEvolveLaunchingWorkspaces = new Set();
const recentSemanticEvolveLaunches = new Map();

export const R1_BLACKLIST_RE =
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|404 Not Found|ERESOLVE|Could not resolve host|network error|timeout of \d+ms exceeded/i;

export const INJECT_OUTCOME_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_ANCHOR_THROTTLE_MS = 10 * 60 * 1000;
export const INACTIVE_MEMORY_DAYS = 60;

const DAY_MS = 24 * 3600 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const SIXTY_DAYS_MS = INACTIVE_MEMORY_DAYS * DAY_MS;
const D6_BATCH_LIMIT = 50;
const R1_MIN_OCCURRENCES = 3;
const R1_MIN_UNIQUE_SESSIONS = 2;
const R2_MIN_SIGNALS = 5;
const MAX_TRANSCRIPT_SCAN_BYTES = 512 * 1024;
const MAX_JSON_FILE_BYTES = 1024 * 1024;

const VALID_INBOX_TARGET_SET = new Set(INBOX_TARGET_KINDS);
const MEMORY_TARGET_KIND_SET = new Set([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global'
]);
const MAX_SCOPE_REASON_CHARS = 200;
const VALID_HYGIENE_SEVERITIES = new Set(['warn', 'block']);
const SKILL_DRAFT_NAME_RE = /^[a-z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SKIP_REVIEW_RE = /skip-review/i;

const EDIT_SIGNAL_TYPES = new Set([
  'repeat_file_edit',
  'file_edit',
  'write_tool',
  'code_edit',
  'edit'
]);

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'patch_file',
  'apply_patch',
  'apply_edits',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

// 模块级防重入锁（防止同进程并发挖掘交错写入）
let miningRunning = false;
// 代码锚点防腐工作区节流表：`${resolve(dataDir)}|${workspaceHash}` -> { lastAuditAt, gitHeadMtimeMs }
const anchorAuditThrottleMap = new Map();

const MAX_BUSY_RETRIES = 6;

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.errstr || '').toUpperCase();
  const code = String(err?.errcode ?? err?.code ?? '').toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('DATABASE IS LOCKED') || code.includes('SQLITE_BUSY');
}

function runBusyRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_BUSY_RETRIES && isSqliteBusyError(err)) {
        sleepSyncMs(12 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function sanitizePlainObject(obj) {
  if (!isPlainObject(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function safeParseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? sanitizePlainObject(parsed) : {};
  } catch {
    return {};
  }
}

function safeParseJsonArray(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeTruncateChars(text, maxChars) {
  const str = String(text ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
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

function hasBomPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  if ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe)) return true;
  return false;
}

function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 虚拟卷不支持 native realpath 时回退标准实现
    }
  }
  return realpathSync(targetPath);
}

function toComparePath(p) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return (/^[A-Za-z]:/.test(norm) || process.platform === 'win32') ? norm.toLowerCase() : norm;
}

function isInsideDir(rootDir, targetAbs) {
  const rootCmp = toComparePath(rootDir);
  const targetCmp = toComparePath(targetAbs);
  const rel = relative(rootCmp, targetCmp).replace(/\\/g, '/');
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function isSafeRelativeWorkspacePattern(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('\0')) return false;
  const norm = trimmed.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!norm) return false;
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    isAbsolute(trimmed) ||
    isAbsolute(norm) ||
    /^[A-Za-z]:/.test(norm)
  ) {
    return false;
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(norm)) return false;
  return true;
}

function mergeStringArraysUnique(existingArr, incomingArr) {
  const out = [];
  const seen = new Set();
  for (const list of [existingArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const clean = String(item ?? '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function getAnchorKey(anchor) {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return '';
  if (typeof anchor.pkg === 'string' && anchor.pkg.trim()) {
    return `pkg:${anchor.pkg.trim()}`;
  }
  if (typeof anchor.file === 'string' && anchor.file.trim()) {
    const line = Number.isInteger(Number(anchor.line)) ? Math.trunc(Number(anchor.line)) : 1;
    return `file:${anchor.file.trim()}:${line}:${String(anchor.snippet || '').trim()}`;
  }
  return '';
}

function mergeCodeAnchorsUnique(existingArr, incomingArr) {
  const out = [];
  const seen = new Set();
  for (const list of [existingArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = getAnchorKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(sanitizePlainObject(item));
    }
  }
  return out;
}

function computeProposalDedupeKey(workspaceHash, targetKind, title) {
  const normTitle = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(`${workspaceHash}|${targetKind}|${normTitle}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

function parseEntryTsMs(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return Math.trunc(entry.ts);
  }
  const raw = entry.created_at || entry.timestamp;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return null;
}

function resolveSafeWorkspaceTarget(workspaceRoot, relPath, { requireFileExists = false } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return { ok: false, reason: 'missing_workspace_root', absRoot: '', absTarget: '' };
  }
  if (!isSafeRelativeWorkspacePattern(relPath)) {
    return { ok: false, reason: 'unsafe_relative_path', absRoot: '', absTarget: '' };
  }
  try {
    const absRoot = resolve(workspaceRoot.trim());
    const rootStat = statSync(absRoot);
    if (!rootStat.isDirectory()) {
      return { ok: false, reason: 'invalid_workspace_root', absRoot, absTarget: '' };
    }
    const cleanRel = relPath.trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
    const absTarget = resolve(absRoot, cleanRel);
    if (!isInsideDir(absRoot, absTarget)) {
      return { ok: false, reason: 'path_escape', absRoot, absTarget };
    }

    const realRoot = safeRealpath(absRoot);
    if (requireFileExists) {
      let lst;
      try {
        lst = lstatSync(absTarget);
      } catch {
        return { ok: false, reason: 'missing_file', absRoot, absTarget };
      }
      if (!lst.isFile() && !lst.isSymbolicLink()) {
        return { ok: false, reason: 'not_a_file', absRoot, absTarget };
      }
      const realTarget = safeRealpath(absTarget);
      const st = statSync(realTarget);
      if (!st.isFile() || !isInsideDir(realRoot, realTarget)) {
        return { ok: false, reason: 'path_escape', absRoot, absTarget };
      }
      return { ok: true, reason: '', absRoot, absTarget: realTarget };
    }

    const realTarget = realpathWithNearestAncestor(absTarget);
    if (!isInsideDir(realRoot, realTarget)) {
      return { ok: false, reason: 'path_escape', absRoot, absTarget };
    }
    return { ok: true, reason: '', absRoot, absTarget };
  } catch (err) {
    return { ok: false, reason: err?.message || 'workspace_path_error', absRoot: '', absTarget: '' };
  }
}

function inferStackTagsForWorkspace(wsHash, workspaceRoot, { dataDir, settings, now } = {}) {
  if (workspaceRoot) {
    try {
      const base = settings || loadSettings({ dataDir });
      const policy = resolveEffectivePolicy(base, workspaceRoot, { dataDir, now, emitEvents: false });
      if (Array.isArray(policy?.stackTags)) {
        return policy.stackTags;
      }
    } catch {
      // 回落从既有索引读取 stackTags
    }
  }
  if (wsHash) {
    const prevIdx = readMemoryIndex(wsHash, { dataDir });
    if (Array.isArray(prevIdx?.entries)) {
      return [...new Set(prevIdx.entries.filter((e) => e.scope === 'stack' && e.stackTag).map((e) => e.stackTag))];
    }
  }
  return [];
}

function rebuildAffectedWorkspaceIndexes({
  dataDir,
  workspaceHash: wsHash = '',
  workspaceRoot = '',
  stackTags = null,
  includeAllIndexed = false,
  now = Date.now()
}) {
  const targets = new Set();
  if (wsHash) targets.add(wsHash);
  if (includeAllIndexed) {
    const projectsDir = join(resolvePluginDataDir(dataDir), 'projects');
    if (existsSync(projectsDir)) {
      try {
        for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
          if (entry.isDirectory() && existsSync(join(projectsDir, entry.name, 'memory-index.json'))) {
            targets.add(entry.name);
          }
        }
      } catch {
        // Fail-Open
      }
    }
  }
  const rebuilt = [];
  for (const targetWs of targets) {
    const tags = Array.isArray(stackTags) && targetWs === wsHash
      ? stackTags
      : inferStackTagsForWorkspace(targetWs, targetWs === wsHash ? workspaceRoot : '', { dataDir, now });
    rebuildMemoryIndex(targetWs, { dataDir, stackTags: tags, now });
    rebuilt.push(targetWs);
  }
  return rebuilt;
}

// =============================================================================
// 1. D3 提案输入契约校验
// =============================================================================

function validateStringArrayField(raw, fieldName, maxLen, { safeRelative = false, maxItemChars = 256 } = {}) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `${fieldName} 必须为数组` };
  }
  if (raw.length > maxLen) {
    return { ok: false, reason: `${fieldName} 数量不能超过 ${maxLen}` };
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string') {
      return { ok: false, reason: `${fieldName}[${i}] 必须为字符串` };
    }
    const trimmed = item.trim();
    if (!trimmed) {
      return { ok: false, reason: `${fieldName}[${i}] 不能为空` };
    }
    if (trimmed.length > maxItemChars) {
      return { ok: false, reason: `${fieldName}[${i}] 长度超过 ${maxItemChars}` };
    }
    if (safeRelative && !isSafeRelativeWorkspacePattern(trimmed)) {
      return { ok: false, reason: `${fieldName}[${i}] 包含越界或绝对路径：${trimmed}` };
    }
    const norm = safeRelative ? trimmed.replace(/\\/g, '/').replace(/^\.\/+/, '') : trimmed;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return { ok: true, value: out };
}

function validateEvidenceField(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'evidence 必须为对象' };
  }
  const clean = sanitizePlainObject(raw);
  const out = {};
  for (const key of ['sessions', 'commands', 'files']) {
    if (clean[key] !== undefined) {
      if (!Array.isArray(clean[key])) {
        return { ok: false, reason: `evidence.${key} 必须为数组` };
      }
      const list = [];
      for (const item of clean[key]) {
        if (typeof item !== 'string') {
          return { ok: false, reason: `evidence.${key} 成员必须为字符串` };
        }
        const t = item.trim();
        if (t) list.push(t);
      }
      out[key] = list;
    }
  }
  if (clean.count !== undefined) {
    const cnt = Number(clean.count);
    if (!Number.isFinite(cnt) || cnt < 0) {
      return { ok: false, reason: 'evidence.count 必须为非负数字' };
    }
    out.count = Math.trunc(cnt);
  }
  for (const [k, v] of Object.entries(clean)) {
    if (k in out) continue;
    out[k] = v;
  }
  return { ok: true, value: out };
}

function validateCodeAnchorsField(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'codeAnchors 必须为数组' };
  }
  if (raw.length > 10) {
    return { ok: false, reason: 'codeAnchors 数量不能超过 10' };
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      return { ok: false, reason: `codeAnchors[${i}] 必须为对象` };
    }
    if (typeof item.pkg === 'string' && item.pkg.trim()) {
      out.push({ pkg: item.pkg.trim().slice(0, 128) });
      continue;
    }
    if (typeof item.file === 'string' && item.file.trim()) {
      if (!isSafeRelativeWorkspacePattern(item.file)) {
        return { ok: false, reason: `codeAnchors[${i}].file 越界或非法` };
      }
      const lineNum = item.line === undefined ? 1 : Number(item.line);
      if (!Number.isInteger(lineNum) || lineNum < 1) {
        return { ok: false, reason: `codeAnchors[${i}].line 必须为正整数` };
      }
      const snippet = typeof item.snippet === 'string'
        ? safeTruncateChars(item.snippet.trim(), MAX_ANCHOR_SNIPPET_CHARS)
        : '';
      out.push({
        file: item.file.trim().replace(/\\/g, '/').replace(/^\.\/+/, ''),
        line: lineNum,
        snippet
      });
      continue;
    }
    return { ok: false, reason: `codeAnchors[${i}] 必须包含 file 或 pkg` };
  }
  return { ok: true, value: out };
}

/**
 * 校验演进提案输入（供 CLI import-proposals 与面板 RPC 共用）
 * @returns {{ ok: true, value: object } | { ok: false, reason: string }}
 */
export function validateProposalInput(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: '提案必须为 JSON 对象' };
  }

  const targetKind = String(raw.targetKind ?? raw.target_kind ?? '').trim();
  if (!VALID_INBOX_TARGET_SET.has(targetKind)) {
    return { ok: false, reason: `非法 targetKind：${targetKind || '(空)'}` };
  }

  const rawTitle = raw.title;
  if (typeof rawTitle !== 'string') {
    return { ok: false, reason: 'title 必须为字符串' };
  }
  const title = rawTitle.trim();
  if (!title) {
    return { ok: false, reason: 'title 不能为空' };
  }
  if (title.length > MAX_MEMORY_TITLE_CHARS) {
    return { ok: false, reason: `title 长度超过 ${MAX_MEMORY_TITLE_CHARS} 字上限` };
  }

  let rationale = '';
  if (raw.rationale !== undefined && raw.rationale !== null) {
    if (typeof raw.rationale !== 'string') {
      return { ok: false, reason: 'rationale 必须为字符串' };
    }
    rationale = raw.rationale.trim();
    if (rationale.length > MAX_PROPOSAL_RATIONALE_CHARS) {
      return { ok: false, reason: `rationale 长度超过 ${MAX_PROPOSAL_RATIONALE_CHARS} 字上限` };
    }
  }

  const evCheck = validateEvidenceField(raw.evidence);
  if (!evCheck.ok) return evCheck;

  const rawDraft = raw.draftPayload ?? raw.draft_payload;
  if (!isPlainObject(rawDraft)) {
    return { ok: false, reason: 'draftPayload 必须为对象' };
  }
  const draft = sanitizePlainObject(rawDraft);
  const workspaceHash = String(raw.workspaceHash ?? raw.workspace_hash ?? '').trim();

  let validatedDraft;
  let estimatedTokenTax = 0;

  if (
    targetKind === 'memory_private' ||
    targetKind === 'memory_shared' ||
    targetKind === 'memory_stack' ||
    targetKind === 'memory_global'
  ) {
    let memTitle = title;
    if (draft.title !== undefined && draft.title !== null) {
      if (typeof draft.title !== 'string' || !draft.title.trim()) {
        return { ok: false, reason: 'draftPayload.title 不能为空字符串' };
      }
      memTitle = draft.title.trim();
      if (memTitle.length > MAX_MEMORY_TITLE_CHARS) {
        return { ok: false, reason: `draftPayload.title 超过 ${MAX_MEMORY_TITLE_CHARS} 字上限` };
      }
    }

    if (typeof draft.guidance !== 'string' || !draft.guidance.trim()) {
      return { ok: false, reason: `${targetKind} 的 draftPayload.guidance 必须为非空字符串` };
    }
    const guidance = draft.guidance.trim();
    if (guidance.length > MAX_FULL_GUIDANCE_CHARS) {
      return { ok: false, reason: `draftPayload.guidance 长度超过 ${MAX_FULL_GUIDANCE_CHARS} 字上限` };
    }

    let category = 'general';
    if (draft.category !== undefined && draft.category !== null) {
      if (typeof draft.category !== 'string' || !draft.category.trim()) {
        return { ok: false, reason: 'draftPayload.category 必须为非空字符串' };
      }
      category = draft.category.trim().slice(0, 64);
    }

    const globsCheck = validateStringArrayField(draft.pathGlobs, 'draftPayload.pathGlobs', MAX_MEMORY_GLOBS, {
      safeRelative: true,
      maxItemChars: 160
    });
    if (!globsCheck.ok) return globsCheck;

    const sigsCheck = validateStringArrayField(
      draft.errorSignatures,
      'draftPayload.errorSignatures',
      MAX_MEMORY_ERROR_SIGNATURES,
      { maxItemChars: 128 }
    );
    if (!sigsCheck.ok) return sigsCheck;

    const kwCheck = validateStringArrayField(draft.keywords, 'draftPayload.keywords', MAX_MEMORY_KEYWORDS, {
      maxItemChars: 64
    });
    if (!kwCheck.ok) return kwCheck;

    const anchorsCheck = validateCodeAnchorsField(draft.codeAnchors);
    if (!anchorsCheck.ok) return anchorsCheck;

    const rawStackTag = draft.stackTag ?? draft.stack_tag ?? raw.stackTag ?? '';
    if (rawStackTag !== '' && typeof rawStackTag !== 'string') {
      return { ok: false, reason: 'stackTag 必须为字符串' };
    }
    const stackTag = String(rawStackTag || '').trim();
    if (targetKind === 'memory_stack' && !stackTag) {
      return { ok: false, reason: 'memory_stack 必须提供非空 draftPayload.stackTag' };
    }
    if (stackTag.length > MAX_STACK_TAG_LEN) {
      return { ok: false, reason: `stackTag 长度不能超过 ${MAX_STACK_TAG_LEN}` };
    }

    const rawScopeReason = draft.scopeReason ?? draft.scope_reason ?? '';
    if (rawScopeReason !== '' && typeof rawScopeReason !== 'string') {
      return { ok: false, reason: 'draftPayload.scopeReason 必须为字符串' };
    }
    const scopeReason = safeTruncateChars(String(rawScopeReason || '').trim(), MAX_SCOPE_REASON_CHARS);

    validatedDraft = {
      category,
      title: memTitle,
      guidance,
      pathGlobs: globsCheck.value,
      errorSignatures: sigsCheck.value,
      keywords: kwCheck.value,
      ...(anchorsCheck.value.length > 0 ? { codeAnchors: anchorsCheck.value } : {}),
      ...(stackTag ? { stackTag } : {}),
      ...(scopeReason ? { scopeReason } : {})
    };
  } else if (targetKind === 'hygiene_rule') {
    if (typeof draft.pattern !== 'string' || !draft.pattern.trim()) {
      return { ok: false, reason: 'hygiene_rule 的 draftPayload.pattern 不能为空' };
    }
    const pattern = draft.pattern.trim();
    if (pattern.length > MAX_HYGIENE_RULE_PATTERN_CHARS) {
      return { ok: false, reason: `hygiene_rule.pattern 超过 ${MAX_HYGIENE_RULE_PATTERN_CHARS} 字上限` };
    }
    try {
      // 校验正则语法合法
      new RegExp(pattern);
    } catch (err) {
      return { ok: false, reason: `hygiene_rule.pattern 正则编译失败：${err?.message || 'invalid regex'}` };
    }

    let message = '';
    if (draft.message !== undefined && draft.message !== null) {
      if (typeof draft.message !== 'string') {
        return { ok: false, reason: 'hygiene_rule.message 必须为字符串' };
      }
      message = draft.message.trim();
      if (message.length > MAX_HYGIENE_RULE_MESSAGE_CHARS) {
        return { ok: false, reason: `hygiene_rule.message 超过 ${MAX_HYGIENE_RULE_MESSAGE_CHARS} 字上限` };
      }
    }

    const filesCheck = validateStringArrayField(draft.files, 'draftPayload.files', MAX_HYGIENE_RULE_FILES, {
      safeRelative: true,
      maxItemChars: 256
    });
    if (!filesCheck.ok) return filesCheck;

    const severity = typeof draft.severity === 'string' ? draft.severity.trim() : '';
    if (!VALID_HYGIENE_SEVERITIES.has(severity)) {
      return { ok: false, reason: "hygiene_rule.severity 仅允许 'warn' 或 'block'" };
    }

    validatedDraft = {
      pattern,
      message,
      files: filesCheck.value,
      severity
    };
  } else if (targetKind === 'checklist_item') {
    if (typeof draft.heading !== 'string' || !draft.heading.trim()) {
      return { ok: false, reason: 'checklist_item 的 draftPayload.heading 不能为空' };
    }
    if (typeof draft.item !== 'string' || !draft.item.trim()) {
      return { ok: false, reason: 'checklist_item 的 draftPayload.item 不能为空' };
    }
    const heading = draft.heading.trim();
    const item = draft.item.trim();
    if (heading.length > 160) {
      return { ok: false, reason: 'checklist_item.heading 长度不能超过 160 字' };
    }
    if (item.length > 800) {
      return { ok: false, reason: 'checklist_item.item 长度不能超过 800 字' };
    }
    validatedDraft = { heading, item };
  } else if (targetKind === 'skill_draft') {
    if (typeof draft.name !== 'string' || !SKILL_DRAFT_NAME_RE.test(draft.name.trim())) {
      return { ok: false, reason: 'skill_draft.name 仅允许 [a-z0-9_-] 且长度在 1..64 之间' };
    }
    if (typeof draft.content !== 'string' || !draft.content.trim()) {
      return { ok: false, reason: 'skill_draft.content 必须为非空字符串' };
    }
    const contentBytes = Buffer.byteLength(draft.content, 'utf8');
    if (contentBytes > MAX_SKILL_DRAFT_BYTES) {
      return { ok: false, reason: `skill_draft.content 超过 ${MAX_SKILL_DRAFT_BYTES} 字节上限` };
    }
    estimatedTokenTax = Math.ceil(contentBytes / 4);
    validatedDraft = {
      name: draft.name.trim(),
      content: draft.content
    };
  } else if (targetKind === 'tiangong_calibration') {
    if (typeof draft.settingPath !== 'string' || !draft.settingPath.trim()) {
      return { ok: false, reason: 'tiangong_calibration.settingPath 不能为空' };
    }
    if (typeof draft.reason !== 'string' || !draft.reason.trim()) {
      return { ok: false, reason: 'tiangong_calibration.reason 不能为空' };
    }
    validatedDraft = {
      settingPath: draft.settingPath.trim().slice(0, 160),
      ...(draft.currentValue !== undefined ? { currentValue: draft.currentValue } : {}),
      ...(draft.suggestedValue !== undefined ? { suggestedValue: draft.suggestedValue } : {}),
      reason: draft.reason.trim().slice(0, 400)
    };
  } else if (targetKind === 'stale_cleanup') {
    if (!Array.isArray(draft.memoryIds) || draft.memoryIds.length === 0) {
      return { ok: false, reason: 'stale_cleanup.memoryIds 必须为非空整数数组' };
    }
    const memoryIds = [];
    const seenIds = new Set();
    for (const rawId of draft.memoryIds) {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) {
        return { ok: false, reason: 'stale_cleanup.memoryIds 仅允许正整数' };
      }
      if (!seenIds.has(id)) {
        seenIds.add(id);
        memoryIds.push(id);
      }
    }
    const titles = Array.isArray(draft.titles)
      ? draft.titles.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
      : [];
    const action = draft.action === 'prune_anchors' ? 'prune_anchors' : 'archive';
    validatedDraft = {
      memoryIds,
      titles,
      action,
      reason: typeof draft.reason === 'string' && draft.reason.trim() ? draft.reason.trim() : 'stale'
    };
  }

  return {
    ok: true,
    value: {
      workspaceHash,
      targetKind,
      title,
      rationale,
      evidence: evCheck.value,
      draftPayload: validatedDraft,
      estimatedTokenTax
    }
  };
}

// =============================================================================
// 2. D2 / D6 确定性挖掘
// =============================================================================

function mergePendingStaleCleanupProposal({
  dataDir,
  workspaceHash = '',
  title,
  rationale,
  memoryIds,
  titles,
  reason,
  evidence,
  inboxSoftCap = 100,
  now = Date.now()
}) {
  const cleanIds = [];
  const idSeen = new Set();
  for (const rawId of Array.isArray(memoryIds) ? memoryIds : []) {
    const id = Math.trunc(Number(rawId));
    if (Number.isInteger(id) && id > 0 && !idSeen.has(id)) {
      idSeen.add(id);
      cleanIds.push(id);
    }
  }
  if (cleanIds.length === 0) {
    return { rejected: false, deduplicated: false, id: null };
  }

  const cleanTitles = mergeStringArraysUnique([], titles);
  const wsHash = String(workspaceHash || '').trim();
  const dedupeKey = computeProposalDedupeKey(wsHash, 'stale_cleanup', title);

  const createRes = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'stale_cleanup',
      title,
      rationale,
      dedupeKey,
      evidence: evidence || { count: cleanIds.length, memoryIds: cleanIds.map(String) },
      draftPayload: {
        memoryIds: cleanIds,
        titles: cleanTitles,
        action: 'archive',
        reason
      },
      estimatedTokenTax: 0
    },
    { dataDir, inboxSoftCap, skipIfLocked: false, now }
  );

  // 若命中已有 pending 提案，同步把新记忆 ID 与标题并集写回 draft_payload_json
  if (!createRes.rejected && createRes.deduplicated && createRes.id) {
    const db = openEvolutionDb({ dataDir });
    try {
      runBusyRetry(() => {
        db.exec('BEGIN IMMEDIATE;');
        try {
          const row = db.prepare('SELECT draft_payload_json FROM evolution_inbox WHERE id = ?').get(createRes.id);
          const prevDraft = safeParseJsonObject(row?.draft_payload_json);
          const mergedIds = [];
          const seenMerged = new Set();
          for (const id of [...(Array.isArray(prevDraft.memoryIds) ? prevDraft.memoryIds : []), ...cleanIds]) {
            const num = Math.trunc(Number(id));
            if (Number.isInteger(num) && num > 0 && !seenMerged.has(num)) {
              seenMerged.add(num);
              mergedIds.push(num);
            }
          }
          const mergedTitles = mergeStringArraysUnique(prevDraft.titles, cleanTitles);
          const nextDraft = {
            ...prevDraft,
            memoryIds: mergedIds,
            titles: mergedTitles,
            action: prevDraft.action || 'archive',
            reason: prevDraft.reason || reason
          };
          db.prepare('UPDATE evolution_inbox SET draft_payload_json = ? WHERE id = ?').run(
            JSON.stringify(nextDraft),
            createRes.id
          );
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* noop */ }
          throw err;
        }
      });
    } finally {
      db.close();
    }
  }

  return createRes;
}

function hasWriteOperationInTranscriptEntries(entries, fromTs, toTs, { enforceWindow = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const entryTs = parseEntryTsMs(entry);
    if (enforceWindow && (entryTs === null || entryTs < fromTs || entryTs > toTs)) {
      continue;
    }
    if (entry.hasWrite === true || entry.edited === true || entry.kind === 'edit') {
      return true;
    }
    if (typeof entry.toolName === 'string' && WRITE_TOOL_NAMES.has(entry.toolName.toLowerCase())) {
      return true;
    }
    if (String(entry.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
      const calls = extractToolCallsFromEntry(entry);
      if (calls.some((c) => {
        const isBatchEdit = /^(?:mcp__?agy-fast__?)?(?:fast_)?apply_edits$/i.test(String(c.toolName || ''));
        return c.editPaths.length > 0 || c.truncatedBatchEdit || (c.kind === 'edit' && !isBatchEdit);
      })) {
        return true;
      }
    }
  }
  return false;
}

function checkSignalRowRepresentsEdit(sigRow, injectId) {
  if (!sigRow || Number(sigRow.id) === Number(injectId)) return false;
  const sigType = String(sigRow.signal_type || '').trim();
  if (EDIT_SIGNAL_TYPES.has(sigType)) return true;
  const payload = safeParseJsonObject(sigRow.payload_json);
  if (payload.hasWrite === true || payload.edited === true || payload.outcome === 'edited') {
    return true;
  }
  if (Array.isArray(payload.editPaths) && payload.editPaths.length > 0) {
    return true;
  }
  if (Number(payload.writeCount) > 0) {
    return true;
  }
  return false;
}

function runD6InjectOutcomeCollection(db, {
  workspaceHash = '',
  appDataDir,
  readTranscriptEntries,
  nowMs
}) {
  const querySql = workspaceHash
    ? `SELECT * FROM friction_signals WHERE signal_type = 'inject' AND processed = 0 AND workspace_hash = ? ORDER BY ts ASC, id ASC LIMIT ${D6_BATCH_LIMIT}`
    : `SELECT * FROM friction_signals WHERE signal_type = 'inject' AND processed = 0 ORDER BY ts ASC, id ASC LIMIT ${D6_BATCH_LIMIT}`;
  const injectRows = workspaceHash
    ? db.prepare(querySql).all(workspaceHash)
    : db.prepare(querySql).all();

  if (injectRows.length === 0) {
    return { processedInjects: 0, edited: 0, noEdit: 0, deferred: 0 };
  }

  const stmtConvSignals = db.prepare(`
    SELECT id, ts, signal_type, target, payload_json
    FROM friction_signals
    WHERE conversation_id = ?
      AND ts >= ?
      AND ts <= ?
      AND id <> ?
  `);
  const stmtInsertOutcome = db.prepare(`
    INSERT OR IGNORE INTO friction_signals (
      uid, ts, workspace_hash, conversation_id, signal_type,
      target, fingerprint, payload_json, processed
    ) VALUES (?, ?, ?, ?, 'inject_outcome', ?, ?, ?, 0)
  `);
  const stmtMarkInjectProcessed = db.prepare('UPDATE friction_signals SET processed = 1 WHERE id = ?');

  const diskTranscriptCache = new Map();
  const loadDiskTranscriptEntries = (convId) => {
    if (diskTranscriptCache.has(convId)) return diskTranscriptCache.get(convId);
    let entries = [];
    if (isSafeConversationId(convId)) {
      const tPath = join(getAntigravityRoot(appDataDir), 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(tPath)) {
        try {
          entries = readTranscriptIncrementalChunk(tPath, 0, MAX_TRANSCRIPT_SCAN_BYTES).entries || [];
        } catch {
          entries = [];
        }
      }
    }
    diskTranscriptCache.set(convId, entries);
    return entries;
  };

  let editedCount = 0;
  let noEditCount = 0;
  let deferredCount = 0;

  runBusyRetry(() => {
    editedCount = 0;
    noEditCount = 0;
    deferredCount = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of injectRows) {
        const injectTs = Number(row.ts || 0);
        const windowEnd = injectTs + INJECT_OUTCOME_WINDOW_MS;
        const convId = String(row.conversation_id || '').trim();
        const injectPayload = safeParseJsonObject(row.payload_json);
        const channel = String(injectPayload.channel || row.target || '').trim() || 'unknown';

        let hasEdit =
          injectPayload.edited === true ||
          injectPayload.hasWrite === true ||
          injectPayload.outcome === 'edited' ||
          Number(injectPayload.writeCount) > 0;

        if (!hasEdit && convId) {
          const windowSignals = stmtConvSignals.all(convId, injectTs, windowEnd, row.id);
          for (const sig of windowSignals) {
            if (checkSignalRowRepresentsEdit(sig, row.id)) {
              hasEdit = true;
              break;
            }
          }
        }

        if (!hasEdit && convId) {
          if (typeof readTranscriptEntries === 'function') {
            try {
              const customEntries = readTranscriptEntries(convId, {
                fromTs: injectTs,
                toTs: windowEnd,
                appDataDir,
                injectRow: row
              });
              if (hasWriteOperationInTranscriptEntries(customEntries, injectTs, windowEnd, { enforceWindow: true })) {
                hasEdit = true;
              }
            } catch {
              // Fail-Open
            }
          } else {
            const diskEntries = loadDiskTranscriptEntries(convId);
            if (hasWriteOperationInTranscriptEntries(diskEntries, injectTs, windowEnd, { enforceWindow: true })) {
              hasEdit = true;
            }
          }
        }

        if (!hasEdit && nowMs < windowEnd) {
          deferredCount += 1;
          continue;
        }

        const outcome = hasEdit ? 'edited' : 'no_edit';
        const outcomeUid = createHash('sha256')
          .update(`inject_outcome|${row.id}|${row.uid}`, 'utf8')
          .digest('hex')
          .slice(0, 24);
        const outcomePayload = {
          channel,
          injectId: Number(row.id),
          injectUid: String(row.uid || ''),
          outcome
        };

        stmtInsertOutcome.run(
          outcomeUid,
          nowMs,
          String(row.workspace_hash || ''),
          convId,
          channel,
          outcome,
          JSON.stringify(outcomePayload),
          // insert 固定 processed = 0 以便 R2 消费
        );
        stmtMarkInjectProcessed.run(row.id);

        if (hasEdit) editedCount += 1;
        else noEditCount += 1;
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
  });

  return {
    processedInjects: editedCount + noEditCount,
    edited: editedCount,
    noEdit: noEditCount,
    deferred: deferredCount
  };
}

function markSignalIdsProcessed(dataDir, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const db = openEvolutionDb({ dataDir });
  try {
    return runBusyRetry(() => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const stmt = db.prepare('UPDATE friction_signals SET processed = 1 WHERE id = ?');
        let changed = 0;
        for (const id of ids) {
          const res = stmt.run(id);
          changed += Number(res?.changes || 0);
        }
        db.exec('COMMIT;');
        return changed;
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
    });
  } finally {
    db.close();
  }
}

function buildCommandPairProposal({ wsHash, fingerprint, rows }) {
  const sessions = [];
  const sessionSeen = new Set();
  const commands = [];
  const cmdSeen = new Set();
  const keywords = [];
  const kwSeen = new Set();

  let sampleFailedCmd = '';
  let sampleSuccessCmd = '';
  let sampleError = '';
  let sampleProgram = '';

  for (const row of rows) {
    const convId = String(row.conversation_id || '').trim();
    if (convId && !sessionSeen.has(convId)) {
      sessionSeen.add(convId);
      sessions.push(convId);
    }

    const payload = safeParseJsonObject(row.payload_json);
    const targetParts = String(row.target || '').split('|');
    const failedCmd = String(payload.failedCommand || payload.command || targetParts[0] || '').trim();
    const successCmd = String(payload.successCommand || payload.fix || payload.fixCommand || failedCmd).trim();
    const errSummary = String(payload.errorSummary || payload.error || targetParts.slice(1).join('|') || '').trim();
    const prog = String(payload.program || extractCommandProgram(failedCmd || successCmd || '') || '').trim();

    if (!sampleFailedCmd && failedCmd) sampleFailedCmd = failedCmd;
    if (!sampleSuccessCmd && successCmd) sampleSuccessCmd = successCmd;
    if (!sampleError && errSummary) sampleError = errSummary;
    if (!sampleProgram && prog) sampleProgram = prog;

    for (const c of [failedCmd, successCmd]) {
      if (c && !cmdSeen.has(c) && commands.length < 10) {
        cmdSeen.add(c);
        commands.push(c);
      }
    }
    if (prog && !kwSeen.has(prog) && keywords.length < MAX_MEMORY_KEYWORDS) {
      kwSeen.add(prog);
      keywords.push(prog);
    }
  }

  const cmdLabel = sampleProgram || sampleFailedCmd.split(/\s+/)[0] || 'command';
  const fpTag = fingerprint ? fingerprint.slice(0, 8) : 'pattern';
  const title = safeTruncateChars(`命令避坑：${cmdLabel} (${fpTag})`, MAX_MEMORY_TITLE_CHARS);
  const rationale = safeTruncateChars(
    `在 ${sessions.length} 个会话中累计出现 ${rows.length} 次失败后修复模式（指纹 ${fingerprint || fpTag}），建议沉淀为项目私有避坑记忆。`,
    MAX_PROPOSAL_RATIONALE_CHARS
  );

  const symptomLine = `症状：执行 \`${safeTruncateChars(sampleFailedCmd || cmdLabel, 140)}\` 报错（${safeTruncateChars(sampleError || fingerprint, 200)}）。`;
  const fixLine = `成功做法：按正确前提或参数执行 \`${safeTruncateChars(sampleSuccessCmd || sampleFailedCmd || cmdLabel, 140)}\` 通过验证。`;
  const guidance = safeTruncateChars(`${symptomLine}\n${fixLine}`, MAX_FULL_GUIDANCE_CHARS);

  return {
    workspaceHash: wsHash,
    targetKind: 'memory_private',
    title,
    rationale,
    dedupeKey: computeProposalDedupeKey(wsHash, 'memory_private', title),
    evidence: {
      count: rows.length,
      sessions,
      commands,
      fingerprint
    },
    draftPayload: {
      category: 'cmd_pattern',
      title,
      guidance,
      pathGlobs: [],
      errorSignatures: fingerprint ? [fingerprint] : [],
      keywords
    },
    estimatedTokenTax: 0
  };
}

/**
 * 执行一次确定性双环挖掘（D6 注入效果回采 -> R1 黄金命令对 -> R2 门禁校准 -> R3 60 天僵尸清理）
 */
export function runDeterministicMining({
  dataDir,
  workspaceHash = '',
  workspaceRoot = '',
  appDataDir,
  settings = null,
  readTranscriptEntries = null,
  now = Date.now(),
  skipIfLocked = true
} = {}) {
  const emptyResult = {
    ok: true,
    skipped: false,
    reason: '',
    d6: { processedInjects: 0, edited: 0, noEdit: 0, deferred: 0 },
    r1: {
      groupsEvaluated: 0,
      belowThresholdGroups: 0,
      maxGroupOccurrences: 0,
      proposalsCreated: 0,
      deduplicated: 0,
      blacklisted: 0,
      consumedSignals: 0
    },
    r2: { proposalsCreated: 0, deduplicated: 0, consumedSignals: 0, pendingCalibrationSignals: 0 },
    r3: { proposalsCreated: 0, deduplicated: 0, candidateMemories: 0 }
  };

  if (miningRunning) {
    return { ...emptyResult, skipped: true, reason: 'already_running' };
  }

  miningRunning = true;
  try {
    const nowMs = normalizeNowMs(now);
    const resolvedDataDir = resolvePluginDataDir(dataDir);
    const shouldYieldForLock = () =>
      skipIfLocked !== false &&
      checkExclusiveLockSkip({ dataDir: resolvedDataDir, skipIfLocked: true, now: nowMs });

    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock' };
    }

    if (!existsSync(getEvolutionDbPath(resolvedDataDir))) {
      return emptyResult;
    }

    let wsFilter = String(workspaceHash || '').trim();
    if (!wsFilter && typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
      try {
        wsFilter = computeWorkspaceHash(workspaceRoot, { requireExists: false });
      } catch {
        wsFilter = '';
      }
    }

    const effectiveSettings = settings || loadSettings({ dataDir: resolvedDataDir });
    const inboxSoftCap = Number(effectiveSettings?.modules?.quotaGuard?.evolution?.inboxSoftCap) || 100;

    // 1) D6 注入效果回采（先于 R2 执行，单轮最多 50 条）
    let d6Res;
    const dbD6 = openEvolutionDb({ dataDir: resolvedDataDir });
    try {
      d6Res = runD6InjectOutcomeCollection(dbD6, {
        workspaceHash: wsFilter,
        appDataDir,
        readTranscriptEntries,
        nowMs
      });
    } finally {
      dbD6.close();
    }

    // 2) 读取 R1、R2 与 R3 候选数据（只读快照，随后释放连接再独立调用 createInboxProposal）
    let cmdPairRows = [];
    let injectOutcomeRows = [];
    let escapeRows = [];
    let staleCandidates = [];

    const dbRead = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    try {
      if (dbRead) {
        cmdPairRows = wsFilter
          ? dbRead.prepare("SELECT * FROM friction_signals WHERE signal_type = 'cmd_fail_then_fix' AND processed = 0 AND workspace_hash = ? ORDER BY ts ASC, id ASC").all(wsFilter)
          : dbRead.prepare("SELECT * FROM friction_signals WHERE signal_type = 'cmd_fail_then_fix' AND processed = 0 ORDER BY ts ASC, id ASC").all();

        injectOutcomeRows = wsFilter
          ? dbRead.prepare("SELECT * FROM friction_signals WHERE signal_type = 'inject_outcome' AND processed = 0 AND workspace_hash = ? ORDER BY ts ASC, id ASC").all(wsFilter)
          : dbRead.prepare("SELECT * FROM friction_signals WHERE signal_type = 'inject_outcome' AND processed = 0 ORDER BY ts ASC, id ASC").all();

        escapeRows = wsFilter
          ? dbRead.prepare("SELECT * FROM friction_signals WHERE signal_type = 'escape_hatch' AND processed = 0 AND workspace_hash = ? ORDER BY ts ASC, id ASC").all(wsFilter)
          : dbRead.prepare("SELECT * FROM friction_signals WHERE signal_type = 'escape_hatch' AND processed = 0 ORDER BY ts ASC, id ASC").all();

        const cutoff60d = nowMs - SIXTY_DAYS_MS;
        staleCandidates = wsFilter
          ? dbRead.prepare(`
              SELECT id, workspace_hash, scope, title, last_hit_ms, created_ms
              FROM project_memories
              WHERE status = 'active'
                AND workspace_hash = ?
                AND ((last_hit_ms IS NOT NULL AND last_hit_ms < ?) OR (last_hit_ms IS NULL AND created_ms < ?))
              ORDER BY id ASC
            `).all(wsFilter, cutoff60d, cutoff60d)
          : dbRead.prepare(`
              SELECT id, workspace_hash, scope, title, last_hit_ms, created_ms
              FROM project_memories
              WHERE status = 'active'
                AND ((last_hit_ms IS NOT NULL AND last_hit_ms < ?) OR (last_hit_ms IS NULL AND created_ms < ?))
              ORDER BY id ASC
            `).all(cutoff60d, cutoff60d);
      }
    } finally {
      try { dbRead?.close(); } catch { /* noop */ }
    }

    // 3) R1 黄金命令对聚合与黑名单过滤
    const r1Stats = {
      groupsEvaluated: 0,
      belowThresholdGroups: 0,
      maxGroupOccurrences: 0,
      proposalsCreated: 0,
      deduplicated: 0,
      blacklisted: 0,
      consumedSignals: 0
    };
    const blacklistedIds = [];
    const r1Groups = new Map();

    for (const row of cmdPairRows) {
      const payload = safeParseJsonObject(row.payload_json);
      const inspectText = [
        row.target,
        payload.errorSummary,
        payload.normalizedError,
        payload.failedCommand,
        payload.successCommand
      ].filter(Boolean).join('\n');

      if (R1_BLACKLIST_RE.test(inspectText)) {
        blacklistedIds.push(row.id);
        r1Stats.blacklisted += 1;
        continue;
      }

      const ws = String(row.workspace_hash || '').trim();
      const fp = String(row.fingerprint || '').trim();
      const groupKey = `${ws}\u0000${fp || String(row.target || '')}`;
      let grp = r1Groups.get(groupKey);
      if (!grp) {
        grp = { wsHash: ws, fingerprint: fp, rows: [], sessions: new Set() };
        r1Groups.set(groupKey, grp);
      }
      grp.rows.push(row);
      const convId = String(row.conversation_id || '').trim();
      if (convId) grp.sessions.add(convId);
    }

    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats };
    }

    if (blacklistedIds.length > 0) {
      markSignalIdsProcessed(resolvedDataDir, blacklistedIds);
    }

    const r1ConsumedIds = [];
    for (const grp of r1Groups.values()) {
      r1Stats.groupsEvaluated += 1;
      if (grp.rows.length < R1_MIN_OCCURRENCES || grp.sessions.size < R1_MIN_UNIQUE_SESSIONS) {
        r1Stats.belowThresholdGroups += 1;
        if (grp.rows.length > r1Stats.maxGroupOccurrences) {
          r1Stats.maxGroupOccurrences = grp.rows.length;
        }
        continue;
      }
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats };
      }
      const proposal = buildCommandPairProposal({
        wsHash: grp.wsHash,
        fingerprint: grp.fingerprint,
        rows: grp.rows
      });
      const createRes = createInboxProposal(proposal, {
        dataDir: resolvedDataDir,
        inboxSoftCap,
        skipIfLocked: false,
        now: nowMs
      });
      if (!createRes.rejected && !createRes.skipped && createRes.id) {
        if (createRes.deduplicated) r1Stats.deduplicated += 1;
        else r1Stats.proposalsCreated += 1;
        for (const r of grp.rows) {
          r1ConsumedIds.push(r.id);
        }
      }
    }
    if (r1ConsumedIds.length > 0) {
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats };
      }
      markSignalIdsProcessed(resolvedDataDir, r1ConsumedIds);
      r1Stats.consumedSignals = r1ConsumedIds.length;
    }

    // 4) R2 门禁校准（仅生成提案，绝不自动改配置）
    const r2Stats = { proposalsCreated: 0, deduplicated: 0, consumedSignals: 0, pendingCalibrationSignals: 0 };
    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
    }
    const r2ConsumedIds = [];
    const uiNoEditByWs = new Map();
    const scultaNoEditByWs = new Map();
    const isScultaChannel = (ch) => ch === 'sculta_3d' || ch === 'sculta3d';

    for (const row of injectOutcomeRows) {
      const payload = safeParseJsonObject(row.payload_json);
      const channel = String(payload.channel || row.target || '').trim();
      const outcome = String(payload.outcome || row.fingerprint || '').trim();
      if (channel === 'ui_craft' && outcome === 'no_edit') {
        const ws = String(row.workspace_hash || '').trim();
        if (!uiNoEditByWs.has(ws)) uiNoEditByWs.set(ws, []);
        uiNoEditByWs.get(ws).push(row);
      } else if (isScultaChannel(channel) && outcome === 'no_edit') {
        const ws = String(row.workspace_hash || '').trim();
        if (!scultaNoEditByWs.has(ws)) scultaNoEditByWs.set(ws, []);
        scultaNoEditByWs.get(ws).push(row);
      } else {
        // 已发生编辑或其他非观测通道的 outcome 标记已消费，避免无限堆积
        r2ConsumedIds.push(row.id);
      }
    }

    const currentUiAuto = effectiveSettings?.modules?.quotaGuard?.uiCraft?.autoInjectEnabled ?? true;
    const currentScultaAuto = effectiveSettings?.modules?.quotaGuard?.sculta3d?.autoInjectEnabled ?? true;
    const calibrationChannelSpecs = [
      {
        rowsByWs: uiNoEditByWs,
        channel: 'ui_craft',
        title: '建议收紧 UI Craft 触发信号或切换轻量模式',
        buildRationale: (count) =>
          `UI Craft 注入后累计 ${count} 次未触发实际编辑（no_edit >= ${R2_MIN_SIGNALS}），可能存在非前端开发误唤醒，建议收紧触发信号或切换轻量模式。`,
        buildDraftPayload: (count) => ({
          settingPath: 'uiCraft.autoInjectEnabled',
          currentValue: Boolean(currentUiAuto),
          suggestedValue: false,
          reason: `UI Craft 注入后连续/累计 ${count} 次无编辑，建议收紧 UI Craft 触发信号或为当前项目切换轻量模式`
        })
      },
      {
        rowsByWs: scultaNoEditByWs,
        channel: 'sculta_3d',
        title: '建议收窄 Sculta 3D 触发词或补充排除词',
        buildRationale: (count) =>
          `Sculta 3D 注入后 30 分钟窗口内累计 ${count} 次未发生编辑（no_edit >= ${R2_MIN_SIGNALS}），建议人工收窄触发词或补充排除词（绝不自动改正则）。`,
        buildDraftPayload: (count) => ({
          settingPath: 'sculta3d.autoInjectEnabled',
          currentValue: Boolean(currentScultaAuto),
          suggestedValue: false,
          suggestionType: 'narrow_trigger_or_add_exclusions',
          reason: `Sculta 3D 注入后 30 分钟窗口内累计 ${count} 次无编辑（no_edit >= ${R2_MIN_SIGNALS}），建议人工收窄触发词或补充排除词`
        })
      }
    ];

    for (const spec of calibrationChannelSpecs) {
      for (const [ws, rows] of spec.rowsByWs.entries()) {
        if (rows.length < R2_MIN_SIGNALS) {
          r2Stats.pendingCalibrationSignals += rows.length;
          continue;
        }
        if (shouldYieldForLock()) {
          return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
        }
        const sessions = [...new Set(rows.map((r) => String(r.conversation_id || '').trim()).filter(Boolean))];
        const createRes = createInboxProposal(
          {
            workspaceHash: ws,
            targetKind: 'tiangong_calibration',
            title: spec.title,
            rationale: safeTruncateChars(spec.buildRationale(rows.length), MAX_PROPOSAL_RATIONALE_CHARS),
            dedupeKey: computeProposalDedupeKey(ws, 'tiangong_calibration', spec.title),
            evidence: {
              count: rows.length,
              sessions,
              channel: spec.channel
            },
            draftPayload: spec.buildDraftPayload(rows.length),
            estimatedTokenTax: 0
          },
          { dataDir: resolvedDataDir, inboxSoftCap, skipIfLocked: false, now: nowMs }
        );
        if (!createRes.rejected && !createRes.skipped && createRes.id) {
          if (createRes.deduplicated) r2Stats.deduplicated += 1;
          else r2Stats.proposalsCreated += 1;
          for (const r of rows) r2ConsumedIds.push(r.id);
        }
      }
    }

    const skipReviewByWs = new Map();
    for (const row of escapeRows) {
      const payload = safeParseJsonObject(row.payload_json);
      const tagText = `${row.target}|${row.fingerprint}|${payload.tag || ''}|${payload.rule || ''}|${payload.reason || ''}`;
      if (!SKIP_REVIEW_RE.test(tagText)) continue;
      const ws = String(row.workspace_hash || '').trim();
      if (!skipReviewByWs.has(ws)) skipReviewByWs.set(ws, []);
      skipReviewByWs.get(ws).push(row);
    }

    const currentMinFiles = Number(effectiveSettings?.modules?.quotaGuard?.dailyReview?.minSubstantiveFiles) || 3;
    const sevenDaysAgo = nowMs - SEVEN_DAYS_MS;

    for (const [ws, rows] of skipReviewByWs.entries()) {
      if (rows.length < R2_MIN_SIGNALS) {
        r2Stats.pendingCalibrationSignals += rows.length;
        continue;
      }
      let recentDefectCount = 0;
      const dbDefect = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
      try {
        if (dbDefect) {
          const rowCnt = ws
            ? dbDefect.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE signal_type = 'review_defect' AND workspace_hash = ? AND ts >= ?").get(ws, sevenDaysAgo)
            : dbDefect.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE signal_type = 'review_defect' AND ts >= ?").get(sevenDaysAgo);
          recentDefectCount = Number(rowCnt?.c || 0);
        }
      } finally {
        try { dbDefect?.close(); } catch { /* noop */ }
      }

      if (recentDefectCount > 0) continue;
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
      }

      const sessions = [...new Set(rows.map((r) => String(r.conversation_id || '').trim()).filter(Boolean))];
      const title = '建议调整日常审查阈值';
      const createRes = createInboxProposal(
        {
          workspaceHash: ws,
          targetKind: 'tiangong_calibration',
          title,
          rationale: safeTruncateChars(
            `累计 ${rows.length} 次通过 #skip-review 跳过审查且近 7 天内零 review_defect 信号，当前审查阈值可能偏高，建议调高日常审查阈值。`,
            MAX_PROPOSAL_RATIONALE_CHARS
          ),
          dedupeKey: computeProposalDedupeKey(ws, 'tiangong_calibration', title),
          evidence: {
            count: rows.length,
            sessions,
            tag: '#skip-review',
            recentReviewDefects: 0
          },
          draftPayload: {
            settingPath: 'dailyReview.minSubstantiveFiles',
            currentValue: currentMinFiles,
            suggestedValue: Math.min(50, currentMinFiles + 2),
            reason: `累计 ${rows.length} 次 #skip-review 且近 7 天零 review_defect，建议调高日常审查阈值（dailyReview.minSubstantiveFiles）`
          },
          estimatedTokenTax: 0
        },
        { dataDir: resolvedDataDir, inboxSoftCap, skipIfLocked: false, now: nowMs }
      );
      if (!createRes.rejected && !createRes.skipped && createRes.id) {
        if (createRes.deduplicated) r2Stats.deduplicated += 1;
        else r2Stats.proposalsCreated += 1;
        for (const r of rows) r2ConsumedIds.push(r.id);
      }
    }

    if (r2ConsumedIds.length > 0) {
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats };
      }
      markSignalIdsProcessed(resolvedDataDir, r2ConsumedIds);
      r2Stats.consumedSignals = r2ConsumedIds.length;
    }

    // 5) R3 60 天僵尸记忆清理提案（按工作区合并为 1 条）
    const r3Stats = { proposalsCreated: 0, deduplicated: 0, candidateMemories: staleCandidates.length };
    if (shouldYieldForLock()) {
      return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats, r3: r3Stats };
    }
    const staleByWs = new Map();
    for (const mem of staleCandidates) {
      const ws = String(mem.workspace_hash || '').trim();
      if (!staleByWs.has(ws)) staleByWs.set(ws, []);
      staleByWs.get(ws).push(mem);
    }

    for (const [ws, mems] of staleByWs.entries()) {
      if (shouldYieldForLock()) {
        return { ...emptyResult, skipped: true, reason: 'exclusive_lock', d6: d6Res, r1: r1Stats, r2: r2Stats, r3: r3Stats };
      }
      const memoryIds = mems.map((m) => Number(m.id));
      const titles = mems.map((m) => String(m.title || ''));
      const res = mergePendingStaleCleanupProposal({
        dataDir: resolvedDataDir,
        workspaceHash: ws,
        title: '清理 60 天未命中休眠记忆',
        rationale: safeTruncateChars(
          `发现 ${mems.length} 条超过 ${INACTIVE_MEMORY_DAYS} 天未命中的活跃记忆，建议归档以保持索引高信噪比。`,
          MAX_PROPOSAL_RATIONALE_CHARS
        ),
        memoryIds,
        titles,
        reason: 'inactive_60d',
        evidence: {
          count: mems.length,
          memoryIds: memoryIds.map(String)
        },
        inboxSoftCap,
        now: nowMs
      });
      if (!res.rejected && !res.skipped && res.id) {
        if (res.deduplicated) r3Stats.deduplicated += 1;
        else r3Stats.proposalsCreated += 1;
      }
    }

    return {
      ok: true,
      skipped: false,
      reason: '',
      d6: d6Res,
      r1: r1Stats,
      r2: r2Stats,
      r3: r3Stats
    };
  } catch (err) {
    return {
      ...emptyResult,
      ok: false,
      reason: String(err?.message || 'mining_error')
    };
  } finally {
    miningRunning = false;
  }
}

/**
 * 格式化确定性挖掘执行结果摘要（供 Sidecar 主路径与 fallback RPC 共用，避免前端静默无解释）
 */
export function formatDeterministicMiningSummary({ mining = null, anchorAudit = null, summary = null } = {}) {
  if (mining?.ok === false) {
    return `演进挖掘失败（${String(mining.reason || '内部异常').trim() || '内部异常'}）`;
  }
  if (mining?.skipped) {
    if (mining.reason === 'exclusive_lock') {
      return '演进挖掘已跳过（CLI 持有独占锁）';
    }
    if (mining.reason === 'already_running') {
      return '演进挖掘已在运行中，请稍后再试';
    }
    return `演进挖掘已跳过（${mining.reason || '未就绪'}）`;
  }

  const r1 = mining?.r1 || {};
  const r2 = mining?.r2 || {};
  const r3 = mining?.r3 || {};
  const d6 = mining?.d6 || {};

  const createdCount =
    Number(r1.proposalsCreated || 0) +
    Number(r2.proposalsCreated || 0) +
    Number(r3.proposalsCreated || 0);
  const deduplicatedCount =
    Number(r1.deduplicated || 0) +
    Number(r2.deduplicated || 0) +
    Number(r3.deduplicated || 0);

  const audits = Array.isArray(anchorAudit) ? anchorAudit : [];
  let anchorStaled = 0;
  let anchorProposals = 0;
  const seenAnchorProposalIds = new Set();
  for (const a of audits) {
    if (!a || typeof a !== 'object') continue;
    anchorStaled += Number(a.staled || 0);
    if (a.proposalId && !seenAnchorProposalIds.has(a.proposalId)) {
      seenAnchorProposalIds.add(a.proposalId);
      anchorProposals += 1;
    }
  }

  const evolvePending = Number(summary?.signalsBreakdown?.evolvePending || 0);

  if (createdCount > 0 || deduplicatedCount > 0 || anchorStaled > 0 || anchorProposals > 0) {
    const hits = [];
    if (createdCount > 0) hits.push(`新增提案 ${createdCount} 条`);
    if (deduplicatedCount > 0) hits.push(`去重累加 ${deduplicatedCount} 条`);
    if (anchorStaled > 0) hits.push(`发现失效代码锚点 ${anchorStaled} 条`);
    else if (anchorProposals > 0) hits.push(`锚点清理提案 ${anchorProposals} 条`);
    const tail = evolvePending > 0
      ? `；另有 ${evolvePending} 条原始摩擦线索可在会话执行 /evolve 提炼`
      : '';
    return `确定性挖掘完成：${hits.join('，')}${tail}`;
  }

  const reasons = [];
  const belowThreshold = Number(r1.belowThresholdGroups || 0);
  if (belowThreshold > 0) {
    const maxOcc = Number(r1.maxGroupOccurrences || 0);
    const maxHint = maxOcc > 0 ? `，最高 ${maxOcc} 次` : '';
    reasons.push(`${belowThreshold} 组命令修复未达 >=${R1_MIN_OCCURRENCES} 次且跨 >=${R1_MIN_UNIQUE_SESSIONS} 会话门槛${maxHint}`);
  }
  const deferredInjects = Number(d6.deferred || 0);
  if (deferredInjects > 0) {
    reasons.push(`${deferredInjects} 条注入观测未满 30 分钟窗口`);
  }
  const pendingCal = Number(r2.pendingCalibrationSignals || 0);
  if (pendingCal > 0) {
    reasons.push(`${pendingCal} 条校准信号未达 >=${R2_MIN_SIGNALS} 次门槛`);
  }
  if (evolvePending > 0) {
    reasons.push(`另有 ${evolvePending} 条原始摩擦线索需在会话运行 /evolve 语义提炼`);
  }

  if (reasons.length > 0) {
    return `确定性挖掘完成：暂无新增提案（${reasons.join('；')}）`;
  }
  return '确定性挖掘完成：暂无新增提案（当前无满足门槛的高摩擦候选）';
}

// =============================================================================
// 3. D5 代码锚点防腐
// =============================================================================

function readPackageJsonDeps(absRoot) {
  const check = resolveSafeWorkspaceTarget(absRoot, 'package.json', { requireFileExists: true });
  if (!check.ok) return null;
  try {
    const st = statSync(check.absTarget);
    if (!st.isFile() || st.size > MAX_JSON_FILE_BYTES) return null;
    const raw = readFileSyncWithRetry(check.absTarget);
    if (raw === null) return null;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isPlainObject(parsed)) return null;
    const depSet = new Set();
    for (const sec of ['dependencies', 'devDependencies', 'peerDependencies']) {
      if (isPlainObject(parsed[sec])) {
        for (const name of Object.keys(parsed[sec])) {
          depSet.add(name);
        }
      }
    }
    return depSet;
  } catch {
    return null;
  }
}

function evaluateSingleMemoryAnchors(mem, absRoot, pkgDepsCache) {
  const anchors = Array.isArray(mem.codeAnchors) ? mem.codeAnchors : [];
  if (anchors.length === 0) {
    return { stale: false, updatedAnchors: null, reasons: [] };
  }

  let anchorsHealed = false;
  const nextAnchors = [];
  const brokenReasons = [];

  for (const anchor of anchors) {
    if (!isPlainObject(anchor)) {
      brokenReasons.push('invalid_anchor');
      continue;
    }

    if (typeof anchor.pkg === 'string' && anchor.pkg.trim()) {
      const pkgName = anchor.pkg.trim();
      if (pkgDepsCache.value === undefined) {
        pkgDepsCache.value = readPackageJsonDeps(absRoot);
      }
      const depSet = pkgDepsCache.value;
      if (!depSet || !depSet.has(pkgName)) {
        brokenReasons.push(`missing_pkg:${pkgName}`);
      } else {
        nextAnchors.push({ ...anchor, pkg: pkgName });
      }
      continue;
    }

    if (typeof anchor.file === 'string' && anchor.file.trim()) {
      const relFile = anchor.file.trim();
      const targetCheck = resolveSafeWorkspaceTarget(absRoot, relFile, { requireFileExists: true });
      if (!targetCheck.ok) {
        brokenReasons.push(`missing_file:${relFile}`);
        continue;
      }

      let rawText;
      try {
        const st = statSync(targetCheck.absTarget);
        if (st.size > MAX_JSON_FILE_BYTES * 2) {
          brokenReasons.push(`oversize_file:${relFile}`);
          continue;
        }
        rawText = readFileSyncWithRetry(targetCheck.absTarget);
      } catch {
        rawText = null;
      }
      if (rawText === null) {
        brokenReasons.push(`unreadable_file:${relFile}`);
        continue;
      }

      const lines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
      const targetLine = Number.isInteger(Number(anchor.line)) && Number(anchor.line) >= 1
        ? Math.trunc(Number(anchor.line))
        : 1;
      const prefix = String(anchor.snippet ?? '').trim().slice(0, ANCHOR_MATCH_PREFIX_CHARS);

      if (!prefix) {
        if (targetLine <= lines.length) {
          nextAnchors.push({ ...anchor, file: relFile, line: targetLine });
        } else {
          brokenReasons.push(`line_out_of_range:${relFile}:${targetLine}`);
        }
        continue;
      }

      const minLine = Math.max(1, targetLine - 3);
      const maxLine = Math.min(lines.length, targetLine + 3);
      let matchedLine = -1;

      if (targetLine >= minLine && targetLine <= maxLine) {
        const trimmedTarget = String(lines[targetLine - 1] || '').trim();
        if (trimmedTarget.startsWith(prefix) || trimmedTarget.includes(prefix)) {
          matchedLine = targetLine;
        }
      }

      if (matchedLine === -1) {
        for (let delta = 1; delta <= 3; delta += 1) {
          for (const candidate of [targetLine + delta, targetLine - delta]) {
            if (candidate < minLine || candidate > maxLine) continue;
            const trimmed = String(lines[candidate - 1] || '').trim();
            if (trimmed.startsWith(prefix) || trimmed.includes(prefix)) {
              matchedLine = candidate;
              break;
            }
          }
          if (matchedLine !== -1) break;
        }
      }

      if (matchedLine === -1) {
        brokenReasons.push(`snippet_mismatch:${relFile}:${targetLine}`);
        continue;
      }

      if (matchedLine !== targetLine) {
        anchorsHealed = true;
      }
      nextAnchors.push({
        ...anchor,
        file: relFile,
        line: matchedLine
      });
      continue;
    }

    brokenReasons.push('unknown_anchor_shape');
  }

  return {
    stale: brokenReasons.length > 0,
    updatedAnchors: anchorsHealed && brokenReasons.length === 0 ? nextAnchors : null,
    reasons: brokenReasons
  };
}

function readGitHeadMtimeMs(absRoot) {
  try {
    const headPath = join(absRoot, '.git', 'HEAD');
    if (existsSync(headPath)) {
      const st = statSync(headPath);
      return Number(st.mtimeMs || 0);
    }
    const dotGit = join(absRoot, '.git');
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const content = readFileSyncWithRetry(dotGit) || '';
      const m = /^\s*gitdir\s*:\s*(.+)$/im.exec(content.replace(/^\uFEFF/, ''));
      if (m && m[1]) {
        const gitHead = join(resolve(absRoot, m[1].trim()), 'HEAD');
        if (existsSync(gitHead)) {
          return Number(statSync(gitHead).mtimeMs || 0);
        }
      }
    }
  } catch {
    // 无 .git 时返回 null
  }
  return null;
}

/**
 * 审计工作区记忆代码锚点（文件行偏移自愈 + 缺失/内容变更/依赖缺失判 stale + 重建索引 + 收件箱清理提案）
 */
export function auditMemoryAnchors({
  dataDir,
  workspaceRoot,
  workspaceHash = '',
  now = Date.now(),
  force = false,
  onlyIfGitHeadChanged = false,
  throttleMs = DEFAULT_ANCHOR_THROTTLE_MS,
  settings = null,
  skipIfLocked = true
} = {}) {
  const empty = {
    ok: true,
    skipped: false,
    reason: '',
    workspaceHash: '',
    checked: 0,
    updatedLines: 0,
    staled: 0,
    staledIds: [],
    proposalId: null
  };

  try {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ...empty, ok: false, reason: 'missing_workspace_root' };
    }
    const nowMs = normalizeNowMs(now);
    const resolvedDataDir = resolvePluginDataDir(dataDir);

    let absRoot;
    let wsHash = String(workspaceHash || '').trim();
    try {
      absRoot = resolve(workspaceRoot.trim());
      if (!statSync(absRoot).isDirectory()) {
        return { ...empty, ok: false, reason: 'invalid_workspace_root' };
      }
      if (!wsHash) {
        wsHash = computeWorkspaceHash(absRoot, { requireExists: true });
      }
    } catch (err) {
      return { ...empty, ok: false, reason: err?.message || 'invalid_workspace_root' };
    }

    const throttleKey = `${resolve(resolvedDataDir)}|${wsHash}`;
    const prevThrottle = anchorAuditThrottleMap.get(throttleKey);
    const safeThrottleMs = Number.isFinite(Number(throttleMs)) && Number(throttleMs) >= 0
      ? Number(throttleMs)
      : DEFAULT_ANCHOR_THROTTLE_MS;
    const currentHeadMtime = readGitHeadMtimeMs(absRoot);

    if (!force && prevThrottle) {
      if (Math.abs(nowMs - prevThrottle.lastAuditAt) < safeThrottleMs) {
        return { ...empty, skipped: true, reason: 'throttled', workspaceHash: wsHash };
      }
      if (
        onlyIfGitHeadChanged &&
        currentHeadMtime !== null &&
        prevThrottle.gitHeadMtimeMs !== null &&
        currentHeadMtime === prevThrottle.gitHeadMtimeMs
      ) {
        return { ...empty, skipped: true, reason: 'git_head_unchanged', workspaceHash: wsHash };
      }
    }

    const shouldYieldForLock = () =>
      skipIfLocked !== false &&
      checkExclusiveLockSkip({ dataDir: resolvedDataDir, skipIfLocked: true, now: nowMs });

    if (shouldYieldForLock()) {
      return { ...empty, skipped: true, reason: 'exclusive_lock', workspaceHash: wsHash };
    }

    if (!existsSync(getEvolutionDbPath(resolvedDataDir))) {
      anchorAuditThrottleMap.set(throttleKey, { lastAuditAt: nowMs, gitHeadMtimeMs: currentHeadMtime });
      return { ...empty, workspaceHash: wsHash };
    }

    const activeMemories = listProjectMemories({
      dataDir: resolvedDataDir,
      workspaceHash: wsHash,
      status: 'active'
    }).filter((m) => Array.isArray(m.codeAnchors) && m.codeAnchors.length > 0);

    if (activeMemories.length === 0) {
      anchorAuditThrottleMap.set(throttleKey, { lastAuditAt: nowMs, gitHeadMtimeMs: currentHeadMtime });
      return { ...empty, workspaceHash: wsHash };
    }

    const pkgDepsCache = { value: undefined };
    const lineUpdates = [];
    const staledMemories = [];

    for (const mem of activeMemories) {
      const evalRes = evaluateSingleMemoryAnchors(mem, absRoot, pkgDepsCache);
      if (evalRes.stale) {
        staledMemories.push({ id: mem.id, title: mem.title, reasons: evalRes.reasons });
      } else if (evalRes.updatedAnchors) {
        lineUpdates.push({ id: mem.id, codeAnchors: evalRes.updatedAnchors });
      }
    }

    if (lineUpdates.length > 0 || staledMemories.length > 0) {
      if (shouldYieldForLock()) {
        return { ...empty, skipped: true, reason: 'exclusive_lock', workspaceHash: wsHash };
      }
      const db = openEvolutionDb({ dataDir: resolvedDataDir });
      try {
        runBusyRetry(() => {
          db.exec('BEGIN IMMEDIATE;');
          try {
            const stmtUpdateAnchors = db.prepare(
              'UPDATE project_memories SET code_anchors_json = ?, updated_ms = ? WHERE id = ?'
            );
            for (const upd of lineUpdates) {
              stmtUpdateAnchors.run(JSON.stringify(upd.codeAnchors), nowMs, upd.id);
            }
            const stmtMarkStale = db.prepare(
              "UPDATE project_memories SET status = 'stale', updated_ms = ? WHERE id = ?"
            );
            for (const stMem of staledMemories) {
              stmtMarkStale.run(nowMs, stMem.id);
            }
            db.exec('COMMIT;');
          } catch (err) {
            try { db.exec('ROLLBACK;'); } catch { /* noop */ }
            throw err;
          }
        });
      } finally {
        db.close();
      }
    }

    let proposalId = null;
    if (staledMemories.length > 0) {
      if (shouldYieldForLock()) {
        return {
          ...empty,
          skipped: true,
          reason: 'exclusive_lock',
          workspaceHash: wsHash,
          checked: activeMemories.length,
          updatedLines: lineUpdates.length,
          staled: staledMemories.length,
          staledIds: staledMemories.map((m) => m.id)
        };
      }
      const stackTags = inferStackTagsForWorkspace(wsHash, absRoot, { dataDir: resolvedDataDir, settings, now: nowMs });
      rebuildMemoryIndex(wsHash, { dataDir: resolvedDataDir, stackTags, now: nowMs });

      const effectiveSettings = settings || loadSettings({ dataDir: resolvedDataDir });
      const inboxSoftCap = Number(effectiveSettings?.modules?.quotaGuard?.evolution?.inboxSoftCap) || 100;
      const staledIds = staledMemories.map((m) => m.id);
      const staledTitles = staledMemories.map((m) => m.title);
      const propRes = mergePendingStaleCleanupProposal({
        dataDir: resolvedDataDir,
        workspaceHash: wsHash,
        title: '清理代码锚点失效记忆',
        rationale: safeTruncateChars(
          `检测到 ${staledMemories.length} 条记忆的代码或依赖锚点已失效，已立即移出召回索引，建议归档清理。`,
          MAX_PROPOSAL_RATIONALE_CHARS
        ),
        memoryIds: staledIds,
        titles: staledTitles,
        reason: 'anchor_stale',
        evidence: {
          count: staledMemories.length,
          memoryIds: staledIds.map(String),
          reasons: staledMemories.flatMap((m) => m.reasons).slice(0, 10)
        },
        inboxSoftCap,
        now: nowMs
      });
      if (propRes?.id) {
        proposalId = propRes.id;
      }
    }

    anchorAuditThrottleMap.set(throttleKey, { lastAuditAt: nowMs, gitHeadMtimeMs: currentHeadMtime });

    return {
      ok: true,
      skipped: false,
      reason: '',
      workspaceHash: wsHash,
      checked: activeMemories.length,
      updatedLines: lineUpdates.length,
      staled: staledMemories.length,
      staledIds: staledMemories.map((m) => m.id),
      proposalId
    };
  } catch (err) {
    return {
      ...empty,
      ok: false,
      reason: String(err?.message || 'anchor_audit_error')
    };
  }
}

// =============================================================================
// 4. D4 四类幂等落盘动作（供面板 RPC 与审批流程统一调用）
// =============================================================================

function getProposalById(dataDir, proposalId) {
  const idNum = Math.trunc(Number(proposalId));
  if (!Number.isInteger(idNum) || idNum <= 0) return null;
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return null;
    const row = db.prepare('SELECT * FROM evolution_inbox WHERE id = ?').get(idNum);
    if (!row) return null;
    return {
      id: Number(row.id),
      createdMs: Number(row.created_ms || 0),
      workspaceHash: String(row.workspace_hash || ''),
      targetKind: String(row.target_kind || ''),
      title: String(row.title || ''),
      rationale: String(row.rationale || ''),
      evidence: safeParseJsonObject(row.evidence_json),
      draftPayload: safeParseJsonObject(row.draft_payload_json),
      dedupeKey: String(row.dedupe_key || ''),
      estimatedTokenTax: row.estimated_token_tax !== null && row.estimated_token_tax !== undefined
        ? Number(row.estimated_token_tax)
        : 0,
      status: String(row.status || 'pending'),
      decidedMs: row.decided_ms !== null && row.decided_ms !== undefined ? Number(row.decided_ms) : null
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function writeSharedMemoryMirror({ workspaceRoot, entry }) {
  const pathCheck = resolveSafeWorkspaceTarget(workspaceRoot, '.claude/tiangong-memory.json', {
    requireFileExists: false
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason, error: `共享记忆路径校验失败：${pathCheck.reason}` };
  }

  const targetPath = pathCheck.absTarget;
  try {
    return withFileLockSync(`${targetPath}.lock`, () => {
      let doc = { version: 1, entries: [] };
      let existedBefore = false;
      let prevBuf = null;
      if (existsSync(targetPath)) {
        const rawBuf = readFileSyncWithRetry(targetPath, { encoding: null });
        if (!rawBuf || rawBuf.length === 0) {
          return { ok: false, reason: 'invalid_json', error: '.claude/tiangong-memory.json 为空或损坏，拒绝写入' };
        }
        if (hasBomPrefix(rawBuf)) {
          return { ok: false, reason: 'bom_rejected', error: '.claude/tiangong-memory.json 包含 UTF-8 BOM，拒绝写入' };
        }
        let parsed;
        try {
          parsed = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          return { ok: false, reason: 'invalid_json', error: '.claude/tiangong-memory.json JSON 语法损坏，拒绝写入' };
        }
        if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
          return { ok: false, reason: 'invalid_schema', error: '.claude/tiangong-memory.json Schema 非法（需 version:1 与 entries 数组），拒绝写入' };
        }
        existedBefore = true;
        prevBuf = Buffer.from(rawBuf);
        doc = {
          version: 1,
          entries: parsed.entries.filter((e) => isPlainObject(e))
        };
      }

      const normTitle = entry.title.trim();
      const idx = doc.entries.findIndex((e) => String(e.title || '').trim() === normTitle);
      if (idx >= 0) {
        const prev = doc.entries[idx];
        doc.entries[idx] = {
          ...sanitizePlainObject(prev),
          category: entry.category || String(prev.category || 'general'),
          title: normTitle,
          guidance: entry.guidance || String(prev.guidance || ''),
          pathGlobs: mergeStringArraysUnique(prev.pathGlobs, entry.pathGlobs),
          errorSignatures: mergeStringArraysUnique(prev.errorSignatures, entry.errorSignatures),
          keywords: mergeStringArraysUnique(prev.keywords, entry.keywords),
          codeAnchors: mergeCodeAnchorsUnique(prev.codeAnchors, entry.codeAnchors)
        };
      } else {
        doc.entries.push(entry);
      }

      atomicWriteFileSync(targetPath, `${JSON.stringify(doc, null, 2)}\n`);
      return { ok: true, filePath: targetPath, snapshot: { existedBefore, prevBuf } };
    });
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || '写入共享记忆镜像失败') };
  }
}

function rollbackSharedMemoryMirror(targetPath, snapshot) {
  if (!targetPath || !snapshot) return;
  try {
    withFileLockSync(`${targetPath}.lock`, () => {
      if (snapshot.existedBefore && Buffer.isBuffer(snapshot.prevBuf)) {
        atomicWriteFileSync(targetPath, snapshot.prevBuf);
      } else if (!snapshot.existedBefore && existsSync(targetPath)) {
        unlinkSync(targetPath);
      }
    });
  } catch {
    // Fail-Open：回滚失败不抛未捕获异常
  }
}

function markProposalApproved(proposalId, resolvedDataDir, nowMs) {
  const decRes = decideInboxProposal(proposalId, 'approved', {
    dataDir: resolvedDataDir,
    skipIfLocked: false,
    now: nowMs
  });
  return Boolean(decRes && decRes.updated > 0);
}

function writeHygieneCustomRule({ workspaceRoot, rule }) {
  const pathCheck = resolveSafeWorkspaceTarget(workspaceRoot, '.claude/hygiene.json', {
    requireFileExists: false
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason, error: `卫生配置路径校验失败：${pathCheck.reason}` };
  }

  const targetPath = pathCheck.absTarget;
  try {
    return withFileLockSync(`${targetPath}.lock`, () => {
      let doc = { customRules: [] };
      if (existsSync(targetPath)) {
        const rawBuf = readFileSyncWithRetry(targetPath, { encoding: null });
        if (!rawBuf || rawBuf.length === 0) {
          return { ok: false, reason: 'invalid_json', error: '.claude/hygiene.json 为空或损坏，拒绝写入' };
        }
        if (hasBomPrefix(rawBuf)) {
          return { ok: false, reason: 'bom_rejected', error: '.claude/hygiene.json 包含 UTF-8 BOM，拒绝写入' };
        }
        let parsed;
        try {
          parsed = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          return { ok: false, reason: 'invalid_json', error: '.claude/hygiene.json JSON 语法损坏，拒绝写入' };
        }
        if (!isPlainObject(parsed)) {
          return { ok: false, reason: 'invalid_json', error: '.claude/hygiene.json 根节点必须为对象，拒绝写入' };
        }
        if (parsed.customRules !== undefined && !Array.isArray(parsed.customRules)) {
          return { ok: false, reason: 'invalid_schema', error: '.claude/hygiene.json 的 customRules 必须为数组，拒绝写入' };
        }
        doc = {
          ...sanitizePlainObject(parsed),
          customRules: Array.isArray(parsed.customRules) ? [...parsed.customRules] : []
        };
      }

      const nextRule = {
        pattern: rule.pattern,
        message: rule.message,
        ...(rule.files.length > 0 ? { files: rule.files } : {}),
        severity: rule.severity
      };
      const existingIdx = doc.customRules.findIndex((r) => isPlainObject(r) && r.pattern === rule.pattern);
      if (existingIdx >= 0) {
        doc.customRules[existingIdx] = nextRule;
      } else {
        doc.customRules.push(nextRule);
      }

      atomicWriteFileSync(targetPath, `${JSON.stringify(doc, null, 2)}\n`);
      return { ok: true, filePath: targetPath };
    });
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || '写入 .claude/hygiene.json 失败') };
  }
}

function normalizeChecklistBulletText(rawLine) {
  return String(rawLine || '')
    .trim()
    .replace(/^[-*]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function writeChecklistItem({ workspaceRoot, heading, item }) {
  const pathCheck = resolveSafeWorkspaceTarget(workspaceRoot, 'docs/review-checklist.md', {
    requireFileExists: false
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason, error: `自检清单路径校验失败：${pathCheck.reason}` };
  }

  const targetPath = pathCheck.absTarget;
  const cleanHeading = heading.trim().replace(/^#{1,6}\s+/, '').trim();
  const cleanBody = item.trim().replace(/^-\s+/, '').trim();
  const bulletLine = `- ${cleanBody}`;
  const normBody = normalizeChecklistBulletText(cleanBody);

  try {
    return withFileLockSync(`${targetPath}.lock`, () => {
      if (!existsSync(targetPath)) {
        const freshText = `# 项目代码审查自检清单\n\n## ${cleanHeading}\n\n${bulletLine}\n`;
        atomicWriteFileSync(targetPath, freshText);
        return { ok: true, filePath: targetPath, deduplicated: false };
      }

      const existingRaw = readFileSyncWithRetry(targetPath);
      if (existingRaw === null) {
        const freshText = `# 项目代码审查自检清单\n\n## ${cleanHeading}\n\n${bulletLine}\n`;
        atomicWriteFileSync(targetPath, freshText);
        return { ok: true, filePath: targetPath, deduplicated: false };
      }

      const normalizedText = existingRaw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
      const lines = normalizedText.split('\n');

      for (const line of lines) {
        if (/^\s*[-*]\s+/.test(line) && normalizeChecklistBulletText(line) === normBody) {
          return { ok: true, filePath: targetPath, deduplicated: true };
        }
      }

      const headingLower = cleanHeading.toLowerCase();
      let matchedHeadingIdx = -1;
      for (let i = 0; i < lines.length; i += 1) {
        const hm = /^#{1,6}\s+(.+)$/.exec(lines[i].trim());
        if (hm && hm[1].trim().toLowerCase() === headingLower) {
          matchedHeadingIdx = i;
          break;
        }
      }

      let nextContent = '';
      if (matchedHeadingIdx >= 0) {
        let nextSectionIdx = lines.length;
        for (let i = matchedHeadingIdx + 1; i < lines.length; i += 1) {
          if (/^#{1,6}\s+/.test(lines[i].trim())) {
            nextSectionIdx = i;
            break;
          }
        }
        let insertAt = nextSectionIdx;
        while (insertAt > matchedHeadingIdx + 1 && lines[insertAt - 1].trim() === '') {
          insertAt -= 1;
        }
        const before = lines.slice(0, insertAt);
        const after = lines.slice(insertAt);
        if (insertAt === matchedHeadingIdx + 1) {
          before.push('');
        }
        before.push(bulletLine);
        if (after.length > 0 && after[0].trim() !== '') {
          before.push('');
        }
        nextContent = [...before, ...after].join('\n').replace(/\n*$/, '\n');
      } else {
        const trimmedEnd = normalizedText.replace(/\n+$/, '');
        const prefix = trimmedEnd ? `${trimmedEnd}\n\n` : '# 项目代码审查自检清单\n\n';
        nextContent = `${prefix}## ${cleanHeading}\n\n${bulletLine}\n`;
      }

      atomicWriteFileSync(targetPath, nextContent);
      return { ok: true, filePath: targetPath, deduplicated: false };
    });
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || '写入 docs/review-checklist.md 失败') };
  }
}

/**
 * 幂等执行演进收件箱提案审批动作（D4：四类落盘 + 驳回）
 */
export function applyInboxProposalDecision({
  dataDir,
  proposalId,
  decision,
  targetMode = '',
  targetKind = '',
  stackTag = '',
  workspaceRoot = '',
  stackTags = null,
  now = Date.now(),
  skipIfLocked = true
} = {}) {
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);

  if (skipIfLocked !== false && checkExclusiveLockSkip({ dataDir: resolvedDataDir, skipIfLocked: true, now: nowMs })) {
    return { ok: false, skipped: true, reason: 'exclusive_lock' };
  }

  const cleanDecision = String(decision ?? '').trim();
  if (cleanDecision !== 'approved' && cleanDecision !== 'rejected') {
    return { ok: false, skipped: false, reason: 'invalid_decision', error: `不支持的决策类型：${cleanDecision}` };
  }

  const proposal = getProposalById(resolvedDataDir, proposalId);
  if (!proposal) {
    return { ok: false, skipped: false, reason: 'proposal_not_found', error: `未找到提案 #${proposalId}` };
  }

  if (cleanDecision === 'rejected') {
    const decRes = decideInboxProposal(proposal.id, 'rejected', {
      dataDir: resolvedDataDir,
      skipIfLocked: false,
      now: nowMs
    });
    if (!decRes || decRes.updated === 0) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 rejected 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'rejected',
      targetKind: proposal.targetKind
    };
  }

  // decision === 'approved'
  let effectiveKind = proposal.targetKind;
  const cleanTargetKind = String(targetKind ?? '').trim();
  const cleanMode = String(targetMode ?? '').trim().toLowerCase();
  if (cleanTargetKind) {
    if (!VALID_INBOX_TARGET_SET.has(cleanTargetKind)) {
      return {
        ok: false,
        skipped: false,
        reason: 'invalid_target_override',
        error: `无效的落地范围覆盖：${cleanTargetKind}`
      };
    }
    if (cleanTargetKind !== proposal.targetKind) {
      if (!MEMORY_TARGET_KIND_SET.has(proposal.targetKind) || !MEMORY_TARGET_KIND_SET.has(cleanTargetKind)) {
        return {
          ok: false,
          skipped: false,
          reason: 'invalid_target_override',
          error: `提案类型 ${proposal.targetKind} 不支持切换为 ${cleanTargetKind}`
        };
      }
      effectiveKind = cleanTargetKind;
    }
  } else if (cleanMode === 'shared' && proposal.targetKind === 'memory_private') {
    effectiveKind = 'memory_shared';
  } else if (cleanMode === 'private' && proposal.targetKind === 'memory_shared') {
    effectiveKind = 'memory_private';
  }

  let normalizedWsRoot = '';
  let normalizedWsHash = '';
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    try {
      normalizedWsRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: false });
      normalizedWsHash = computeWorkspaceHash(normalizedWsRoot, { requireExists: false });
    } catch {
      normalizedWsRoot = '';
      normalizedWsHash = '';
    }
  }
  const derivedWsHash = proposal.workspaceHash || normalizedWsHash || '';

  const rawDraft = proposal.draftPayload || {};
  const cleanStackTagOverride = typeof stackTag === 'string' ? stackTag.trim() : '';
  const draft = cleanStackTagOverride
    ? { ...rawDraft, stackTag: cleanStackTagOverride }
    : rawDraft;

  if (
    effectiveKind === 'memory_private' ||
    effectiveKind === 'memory_stack' ||
    effectiveKind === 'memory_global'
  ) {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: effectiveKind,
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    const vd = validation.value.draftPayload;
    const scope = effectiveKind === 'memory_stack'
      ? 'stack'
      : (effectiveKind === 'memory_global' ? 'global' : 'project_private');
    // 显式指定有效 workspaceRoot 时，project_private 与 memory_shared 保持一致，优先绑定归一化后的目标工作区哈希，避免跨项目覆盖造成哈希/元信息错位
    const memWsHash = scope === 'project_private'
      ? (normalizedWsHash || derivedWsHash)
      : '';
    if (scope === 'project_private' && !memWsHash) {
      return {
        ok: false,
        skipped: false,
        reason: 'missing_workspace_hash',
        error: '写入项目私有记忆需要有效的 workspaceHash 或 workspaceRoot'
      };
    }

    const upsertRes = upsertProjectMemory(
      {
        workspaceHash: memWsHash,
        scope,
        stackTag: scope === 'stack' ? (vd.stackTag || '') : '',
        sourceType: 'native',
        category: vd.category,
        title: vd.title,
        guidance: vd.guidance,
        pathGlobs: vd.pathGlobs,
        errorSignatures: vd.errorSignatures,
        keywords: vd.keywords,
        codeAnchors: vd.codeAnchors || [],
        sourceEvidence: { ...proposal.evidence, proposalId: proposal.id },
        status: 'active'
      },
      { dataDir: resolvedDataDir, skipIfLocked: false, now: nowMs }
    );
    if (!upsertRes || !upsertRes.id) {
      return { ok: false, skipped: false, reason: 'upsert_failed', error: '写入项目记忆表失败' };
    }

    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }

    if (scope === 'project_private' && memWsHash && normalizedWsRoot && normalizedWsHash === memWsHash) {
      recordWorkspaceMeta(memWsHash, { workspaceRoot: normalizedWsRoot, dataDir: resolvedDataDir, now: nowMs });
    }

    const rebuildWsHash = scope === 'project_private'
      ? memWsHash
      : (normalizedWsHash || derivedWsHash);
    const rebuildWsRoot = normalizedWsRoot && rebuildWsHash === normalizedWsHash ? normalizedWsRoot : '';
    const rebuilt = rebuildAffectedWorkspaceIndexes({
      dataDir: resolvedDataDir,
      workspaceHash: rebuildWsHash,
      workspaceRoot: rebuildWsRoot,
      stackTags: rebuildWsHash === (normalizedWsHash || derivedWsHash) ? stackTags : null,
      includeAllIndexed: scope === 'global' || scope === 'stack',
      now: nowMs
    });

    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: effectiveKind,
      memoryId: upsertRes.id,
      rebuiltWorkspaces: rebuilt
    };
  }

  if (effectiveKind === 'memory_shared') {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: 'memory_shared',
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ok: false, skipped: false, reason: 'missing_workspace_root', error: '写入仓库共享记忆需要有效的 workspaceRoot' };
    }

    let wsHashForShared = derivedWsHash;
    let normalizedSharedRoot = normalizedWsRoot;
    try {
      normalizedSharedRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
      wsHashForShared = computeWorkspaceHash(normalizedSharedRoot, { requireExists: false });
    } catch (err) {
      return { ok: false, skipped: false, reason: 'invalid_workspace_root', error: err?.message || '无效的 workspaceRoot' };
    }

    const vd = validation.value.draftPayload;
    const mirrorEntry = {
      category: vd.category,
      title: vd.title,
      guidance: vd.guidance,
      pathGlobs: vd.pathGlobs,
      errorSignatures: vd.errorSignatures,
      keywords: vd.keywords,
      codeAnchors: vd.codeAnchors || []
    };

    const fileRes = writeSharedMemoryMirror({ workspaceRoot, entry: mirrorEntry });
    if (!fileRes.ok) {
      return { ok: false, skipped: false, reason: fileRes.reason, error: fileRes.error };
    }

    const upsertRes = upsertProjectMemory(
      {
        workspaceHash: wsHashForShared,
        scope: 'project_shared',
        sourceType: 'native',
        category: vd.category,
        title: vd.title,
        guidance: vd.guidance,
        pathGlobs: vd.pathGlobs,
        errorSignatures: vd.errorSignatures,
        keywords: vd.keywords,
        codeAnchors: vd.codeAnchors || [],
        sourceEvidence: { ...proposal.evidence, proposalId: proposal.id, sourceFile: '.claude/tiangong-memory.json' },
        status: 'active'
      },
      { dataDir: resolvedDataDir, skipIfLocked: false, now: nowMs }
    );
    if (!upsertRes || !upsertRes.id) {
      rollbackSharedMemoryMirror(fileRes.filePath, fileRes.snapshot);
      return { ok: false, skipped: false, reason: 'upsert_failed', error: '同步写入 DB 共享记忆失败' };
    }

    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      rollbackSharedMemoryMirror(fileRes.filePath, fileRes.snapshot);
      if (upsertRes.created) {
        try {
          const dbCleanup = openEvolutionDb({ dataDir: resolvedDataDir });
          try {
            runBusyRetry(() => {
              dbCleanup.exec('BEGIN IMMEDIATE;');
              try {
                dbCleanup.prepare('DELETE FROM project_memories WHERE id = ?').run(upsertRes.id);
                dbCleanup.exec('COMMIT;');
              } catch (err) {
                try { dbCleanup.exec('ROLLBACK;'); } catch { /* noop */ }
                throw err;
              }
            });
          } finally {
            dbCleanup.close();
          }
        } catch {
          // Fail-Open
        }
      }
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }

    const rebuilt = rebuildAffectedWorkspaceIndexes({
      dataDir: resolvedDataDir,
      workspaceHash: wsHashForShared,
      workspaceRoot: normalizedSharedRoot || workspaceRoot,
      stackTags,
      now: nowMs
    });

    if (normalizedSharedRoot) {
      recordWorkspaceMeta(wsHashForShared, { workspaceRoot: normalizedSharedRoot, dataDir: resolvedDataDir, now: nowMs });
    }

    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'memory_shared',
      filePath: fileRes.filePath,
      memoryId: upsertRes.id,
      rebuiltWorkspaces: rebuilt
    };
  }

  if (effectiveKind === 'hygiene_rule') {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: 'hygiene_rule',
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ok: false, skipped: false, reason: 'missing_workspace_root', error: '写入卫生规则需要有效的 workspaceRoot' };
    }
    const fileRes = writeHygieneCustomRule({ workspaceRoot, rule: validation.value.draftPayload });
    if (!fileRes.ok) {
      return { ok: false, skipped: false, reason: fileRes.reason, error: fileRes.error };
    }
    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'hygiene_rule',
      filePath: fileRes.filePath
    };
  }

  if (effectiveKind === 'checklist_item') {
    const validation = validateProposalInput({
      ...proposal,
      targetKind: 'checklist_item',
      draftPayload: draft
    });
    if (!validation.ok) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: validation.reason };
    }
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      return { ok: false, skipped: false, reason: 'missing_workspace_root', error: '写入自检清单需要有效的 workspaceRoot' };
    }
    const fileRes = writeChecklistItem({
      workspaceRoot,
      heading: validation.value.draftPayload.heading,
      item: validation.value.draftPayload.item
    });
    if (!fileRes.ok) {
      return { ok: false, skipped: false, reason: fileRes.reason, error: fileRes.error };
    }
    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'checklist_item',
      filePath: fileRes.filePath,
      deduplicated: Boolean(fileRes.deduplicated)
    };
  }

  if (effectiveKind === 'skill_draft') {
    const rawContent = typeof draft.content === 'string' ? draft.content : '';
    if (!rawContent.trim() || Buffer.byteLength(rawContent, 'utf8') > MAX_SKILL_DRAFT_BYTES) {
      return { ok: false, skipped: false, reason: 'invalid_proposal', error: 'skill_draft 内容为空或超出 64KB 上限' };
    }
    const rawName = String(draft.name || '').trim().toLowerCase();
    const sanitizedName = rawName.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    if (!sanitizedName) {
      return { ok: false, skipped: false, reason: 'invalid_skill_name', error: 'skill_draft 名称非法' };
    }

    const draftsDir = join(resolvedDataDir, 'evolution-drafts');
    const wsSeg = (derivedWsHash || 'global').replace(/[^a-zA-Z0-9_-]/g, '_') || 'global';
    const draftPath = resolve(draftsDir, `${wsSeg}-${sanitizedName}.md`);
    if (!isInsideDir(draftsDir, draftPath)) {
      return { ok: false, skipped: false, reason: 'path_escape', error: 'skill_draft 输出路径越界' };
    }

    try {
      atomicWriteFileSync(draftPath, rawContent);
    } catch (err) {
      return { ok: false, skipped: false, reason: 'write_failed', error: String(err?.message || '写入技能草案失败') };
    }

    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'skill_draft',
      filePath: draftPath
    };
  }

  if (effectiveKind === 'tiangong_calibration') {
    appendEvent(
      {
        ts: nowMs,
        event: 'Evolution',
        rule: 'calibration_acknowledged',
        action: 'approve',
        target: String(draft.settingPath || proposal.title).slice(0, 80),
        reason: String(draft.reason || proposal.rationale || '用户已确认校准建议').slice(0, 300)
      },
      { dataDir: resolvedDataDir }
    );
    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'tiangong_calibration'
    };
  }

  if (effectiveKind === 'stale_cleanup') {
    const rawIds = Array.isArray(draft.memoryIds) ? draft.memoryIds : [];
    const action = draft.action === 'prune_anchors' ? 'prune_anchors' : 'archive';
    const cleanIds = [];
    const seen = new Set();
    for (const rawId of rawIds) {
      const id = Math.trunc(Number(rawId));
      if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        cleanIds.push(id);
      }
    }

    let updatedCount = 0;
    const affectedWorkspaces = new Set();
    if (derivedWsHash) affectedWorkspaces.add(derivedWsHash);
    let hasGlobalOrStack = false;

    if (cleanIds.length > 0) {
      const db = openEvolutionDb({ dataDir: resolvedDataDir });
      try {
        runBusyRetry(() => {
          updatedCount = 0;
          hasGlobalOrStack = false;
          affectedWorkspaces.clear();
          if (derivedWsHash) affectedWorkspaces.add(derivedWsHash);
          db.exec('BEGIN IMMEDIATE;');
          try {
            const stmtMeta = db.prepare('SELECT id, scope, workspace_hash FROM project_memories WHERE id = ?');
            const stmtUpdate = action === 'prune_anchors'
              ? db.prepare("UPDATE project_memories SET status = 'archived', code_anchors_json = '[]', updated_ms = ? WHERE id = ?")
              : db.prepare("UPDATE project_memories SET status = 'archived', updated_ms = ? WHERE id = ?");
            for (const id of cleanIds) {
              const meta = stmtMeta.get(id);
              if (!meta) continue;
              const res = stmtUpdate.run(nowMs, id);
              updatedCount += Number(res?.changes || 0);
              if (meta.scope === 'global' || meta.scope === 'stack') {
                hasGlobalOrStack = true;
              } else if (meta.workspace_hash) {
                affectedWorkspaces.add(String(meta.workspace_hash));
              }
            }
            db.exec('COMMIT;');
          } catch (err) {
            try { db.exec('ROLLBACK;'); } catch { /* noop */ }
            throw err;
          }
        });
      } finally {
        db.close();
      }
    }

    const rebuilt = [];
    const rootMatchedHash = normalizedWsHash || derivedWsHash;
    if (normalizedWsHash) affectedWorkspaces.add(normalizedWsHash);
    for (const ws of affectedWorkspaces) {
      if (!ws) continue;
      rebuilt.push(...rebuildAffectedWorkspaceIndexes({
        dataDir: resolvedDataDir,
        workspaceHash: ws,
        workspaceRoot: ws === normalizedWsHash ? normalizedWsRoot : '',
        stackTags: ws === rootMatchedHash ? stackTags : null,
        now: nowMs
      }));
    }
    if (hasGlobalOrStack) {
      for (const ws of rebuildAffectedWorkspaceIndexes({
        dataDir: resolvedDataDir,
        includeAllIndexed: true,
        now: nowMs
      })) {
        if (!rebuilt.includes(ws)) rebuilt.push(ws);
      }
    }

    if (!markProposalApproved(proposal.id, resolvedDataDir, nowMs)) {
      return { ok: false, skipped: false, reason: 'decide_failed', error: '更新提案为 approved 失败' };
    }
    return {
      ok: true,
      skipped: false,
      proposalId: proposal.id,
      decision: 'approved',
      targetKind: 'stale_cleanup',
      updatedMemories: updatedCount,
      rebuiltWorkspaces: rebuilt
    };
  }

  return { ok: false, skipped: false, reason: 'unsupported_target_kind', error: `未知提案类型：${effectiveKind}` };
}

// =============================================================================
// 5. CLI / /evolve 只读扫描入口（D3）
// =============================================================================

/**
 * 只读扫描工作区近 N 天摩擦信号汇总与代码锚点健康度（绝不建库、绝不写库）
 */
export function scanWorkspaceEvolution({
  dataDir,
  workspaceRoot,
  sinceDays = 7,
  now = Date.now()
} = {}) {
  const normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
  const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
  const safeSinceDays = Number.isFinite(Number(sinceDays)) && Number(sinceDays) > 0
    ? Number(sinceDays)
    : 7;
  const nowMs = normalizeNowMs(now);
  const cutoffTs = nowMs - safeSinceDays * DAY_MS;
  const resolvedDataDir = resolvePluginDataDir(dataDir);

  let db = null;
  try {
    db = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    if (!db) {
      return {
        workspaceHash: wsHash,
        workspaceRoot: normRoot,
        sinceDays: safeSinceDays,
        dbExists: false,
        sessions: 0,
        signals: [],
        anchorsChecked: 0,
        staleAnchors: [],
        staleAnchorCount: 0
      };
    }

    const sessionRow = db.prepare(`
      SELECT COUNT(DISTINCT conversation_id) AS c
      FROM friction_signals
      WHERE workspace_hash = ? AND ts >= ? AND conversation_id <> ''
    `).get(wsHash, cutoffTs);

    const signalRows = db.prepare(`
      SELECT signal_type AS type, fingerprint, COUNT(*) AS count, MAX(ts) AS lastTs
      FROM friction_signals
      WHERE workspace_hash = ? AND ts >= ?
      GROUP BY signal_type, fingerprint
      ORDER BY count DESC, lastTs DESC
    `).all(wsHash, cutoffTs);

    const memRows = db.prepare(`
      SELECT id, title, code_anchors_json
      FROM project_memories
      WHERE workspace_hash = ? AND status = 'active'
    `).all(wsHash);

    let anchorsChecked = 0;
    const staleAnchors = [];
    const absRoot = resolve(normRoot);
    const pkgDepsCache = { value: undefined };
    for (const m of memRows) {
      const anchors = safeParseJsonArray(m.code_anchors_json);
      if (anchors.length === 0) continue;
      anchorsChecked += anchors.length;
      const evalRes = evaluateSingleMemoryAnchors({ codeAnchors: anchors }, absRoot, pkgDepsCache);
      if (evalRes.stale) {
        staleAnchors.push({
          memoryId: Number(m.id),
          title: String(m.title || ''),
          reasons: evalRes.reasons
        });
      }
    }

    return {
      workspaceHash: wsHash,
      workspaceRoot: normRoot,
      sinceDays: safeSinceDays,
      dbExists: true,
      sessions: Number(sessionRow?.c || 0),
      signals: signalRows.map((r) => ({
        type: String(r.type || ''),
        count: Number(r.count || 0),
        fingerprint: String(r.fingerprint || ''),
        lastTs: Number(r.lastTs || 0)
      })),
      anchorsChecked,
      staleAnchors,
      staleAnchorCount: staleAnchors.length
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// =============================================================================
// 6. 一键语义提炼（经本机 ConversationService 拉起隔离轻量 /evolve 会话）
// =============================================================================

/**
 * 探测天工插件根目录（兼容打包 dist/ 运行态、源码 src/core/ 开发态与默认安装目录）
 */
export function resolvePluginRootForEvolve(env = process.env) {
  const envRoot = String(env?.PLUGIN_ROOT || env?.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return resolve(envRoot).replace(/\\/g, '/');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['..', '../..']) {
      const cand = resolve(here, rel);
      if (existsSync(join(cand, 'plugin.json'))) {
        return cand.replace(/\\/g, '/');
      }
    }
  } catch {
    // 忽略路径探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

/**
 * 组装确定性语义提炼首条 Prompt（显式指引先 read_file 协议文档，不依赖斜杠展开）
 */
export function buildSemanticEvolvePrompt({
  workspaceRoot,
  skillPath = '',
  cliPath = '',
  sinceDays = 7
} = {}) {
  const normWs = String(workspaceRoot || '').trim().replace(/\\/g, '/');
  const pluginRoot = resolvePluginRootForEvolve();
  const resolvedSkill = String(skillPath || '').trim().replace(/\\/g, '/') || `${pluginRoot}/skills/evolve/SKILL.md`;
  const resolvedCli = String(cliPath || '').trim().replace(/\\/g, '/') || `${pluginRoot}/dist/evolution-cli.mjs`;
  const safeDays = Number.isFinite(Number(sinceDays)) && Number(sinceDays) > 0 ? Math.trunc(Number(sinceDays)) : 7;

  return [
    '请对目标工作区执行一次天工主动演进语义提炼（/evolve），仅将提炼出的高置信提案写入天工演进收件箱，严禁直接修改任何源码、规则、技能或仓库文件。',
    '',
    '【必读协议（HTTP CreateConversation 不会自动展开斜杠技能，首步必须 read_file）】',
    `- ${resolvedSkill}`,
    '',
    '【本次提炼参数】',
    `- 目标工作区路径：${normWs}`,
    `- 扫描命令：node "${resolvedCli}" scan --workspace "${normWs}" --since-days ${safeDays} --json`,
    `- 导入命令：node "${resolvedCli}" import-proposals --workspace "${normWs}" --file "<系统临时JSON路径>" --json`,
    '',
    '【执行纪律】',
    '- 严格按协议四步执行：scan 获取高摩擦指纹锚点 -> 派只读子代理（TypeName: "research", Model: "flash"）按锚点抽查并仅返回纯 JSON 数组 -> 写入 UTF-8 无 BOM 临时 JSON 并调用 import-proposals 导入演进收件箱。',
    '- 剔除一次性网络抖动、环境故障与低置信猜测；若近期无值得沉淀的候选，直接如实汇报并结束，不硬凑提案。',
    '- 完成后简要列出新增/累加提案标题与类型并结束，无需等待人工确认。'
  ].join('\n');
}

function checkQuotaBlockedForSemanticEvolve(settings, { quotaSamplesPath, dataDir, appDataDir, now }) {
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return { blocked: false, reason: '' };
  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  if (quota?.byok?.active) return { blocked: false, reason: '' };
  const reasons = [];
  if (quota.fiveHour?.fresh && quota.fiveHour.remainingPct <= qg.quota.swarm5hSoftFreezePct) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（<= 软冻结线 ${qg.quota.swarm5hSoftFreezePct}%）`);
  }
  if (quota.weekly?.fresh && quota.weekly.remainingPct <= qg.quota.weeklySoftFreezePct) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（<= 软冻结线 ${qg.quota.weeklySoftFreezePct}%）`);
  }
  return {
    blocked: reasons.length > 0,
    reason: reasons.join('，')
  };
}

async function callLocalConversationService(origin, csrfToken, method, body, {
  fetchImpl = globalThis.fetch,
  timeoutMs = SEMANTIC_EVOLVE_CREATE_TIMEOUT_MS
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(500, timeoutMs));
  try {
    const res = await fetchImpl(`${origin}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // 保留原始文本供报错诊断
    }
    return { ok: res.ok, status: res.status, text, json };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      text: isAbort ? 'timeout' : String(err?.message || 'fetch_error'),
      json: null,
      networkError: true
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 清理语义提炼内存防重状态（仅用于单元测试隔离）
 */
export function resetSemanticEvolveLaunchState() {
  semanticEvolveLaunchingWorkspaces.clear();
  recentSemanticEvolveLaunches.clear();
}

/**
 * 通过本机 Antigravity ConversationService 拉起隔离轻量（flash）语义提炼会话
 * - 三重护栏：独占锁检查 + 同工作区运行态防并发 + 非 BYOK 低配额保护
 * - 环境未注入 LS 凭据或非环回地址时诚实降级提示手动 /evolve
 */
export async function triggerSemanticEvolveSession({
  workspaceRoot = '',
  workspaceName = '',
  sinceDays = 7,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  settings = null,
  env = process.env,
  lsAddress,
  csrfToken,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  skipQuotaCheck = false
} = {}) {
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const effectiveSettings = settings || loadSettings({ dataDir: resolvedDataDir });

  if (
    effectiveSettings?.enabled === false ||
    effectiveSettings?.modules?.quotaGuard?.enabled === false ||
    effectiveSettings?.modules?.quotaGuard?.evolution?.enabled === false
  ) {
    return {
      ok: false,
      skipped: true,
      code: 'DISABLED',
      summary: '语义提炼已跳过（主动演进功能未启用）'
    };
  }

  const rawRoot = String(workspaceRoot || '').trim();
  if (!rawRoot) {
    return {
      ok: false,
      skipped: false,
      code: 'NO_WORKSPACE',
      summary: '语义提炼失败（未探测到有效目标工作区，请先打开项目或在右上角选择工作区）'
    };
  }

  let absRoot;
  let wsHash;
  try {
    absRoot = normalizeWorkspaceRoot(rawRoot, { collapseWorktree: true, requireExists: true });
    wsHash = computeWorkspaceHash(absRoot, { requireExists: false });
  } catch {
    return {
      ok: false,
      skipped: false,
      code: 'INVALID_WORKSPACE',
      summary: '语义提炼失败（目标工作区目录不存在或无法访问）'
    };
  }

  const wsLabel = String(workspaceName || '').trim() || basename(absRoot) || wsHash.slice(0, 8);
  const wsTag = `ws:${wsHash.slice(0, 12)}`;

  if (semanticEvolveLaunchingWorkspaces.has(wsHash)) {
    return {
      ok: false,
      skipped: true,
      code: 'ALREADY_LAUNCHING',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: `正在为「${wsLabel}」拉起语义提炼会话，请稍候。`
    };
  }

  const lockState = isExclusiveLockActive({ dataDir: resolvedDataDir, now: nowMs });
  if (lockState.active) {
    return {
      ok: false,
      skipped: true,
      code: 'EXCLUSIVE_LOCK',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: '演进数据库当前由 CLI 持有独占锁（可能正在导入提案），请稍后再试。'
    };
  }

  if (!skipQuotaCheck) {
    const quotaGate = checkQuotaBlockedForSemanticEvolve(effectiveSettings, {
      quotaSamplesPath,
      dataDir: resolvedDataDir,
      appDataDir,
      now: nowMs
    });
    if (quotaGate.blocked) {
      return {
        ok: false,
        skipped: true,
        code: 'LOW_QUOTA',
        workspaceRoot: absRoot,
        workspaceHash: wsHash,
        workspaceName: wsLabel,
        summary: `当前处于低配额保护区（${quotaGate.reason}），已暂缓拉起语义提炼会话；请在配额恢复后重试或在会话手动运行 /evolve。`
      };
    }
  }

  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  const rawAddr = String(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const origin = rawAddr ? resolveSafeLsOrigin(rawAddr) : null;
  if (!token || !origin) {
    return {
      ok: false,
      skipped: false,
      code: 'LS_UNAVAILABLE',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: '当前 Sidecar 未接通 Antigravity 本地会话接口（缺少会话凭据），请在对话窗口中手动输入 /evolve 执行语义提炼。'
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      skipped: false,
      code: 'FETCH_UNAVAILABLE',
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      summary: '当前运行环境不支持 HTTP 请求，请在对话窗口中手动输入 /evolve 执行语义提炼。'
    };
  }

  semanticEvolveLaunchingWorkspaces.add(wsHash);
  try {
    // 1) 通过本地 ListConversations 检测同工作区是否已有正在运行的语义提炼会话（含客户端 tags 二次核验）
    const listRes = await callLocalConversationService(
      origin,
      token,
      'ListConversations',
      {
        pageSize: 10,
        tags: [EVOLVE_CONVERSATION_TAG, wsTag],
        includeArchived: false
      },
      { fetchImpl, timeoutMs: SEMANTIC_EVOLVE_LIST_TIMEOUT_MS }
    );
    const hasMatchingTags = (conv) => {
      const metaTags = Array.isArray(conv?.metadata?.tags) ? conv.metadata.tags : null;
      const annTags = Array.isArray(conv?.annotations?.tags) ? conv.annotations.tags : null;
      if (!metaTags && !annTags) {
        // 服务端精简对象未回传 tags 时，信任服务端按 tags 过滤结果
        return true;
      }
      const all = new Set([...(metaTags || []), ...(annTags || [])]);
      return all.has(EVOLVE_CONVERSATION_TAG) && all.has(wsTag);
    };
    const listedConvs = listRes.ok && Array.isArray(listRes.json?.conversations)
      ? listRes.json.conversations
      : null;

    if (listedConvs) {
      const running = listedConvs.find(
        (c) =>
          String(c?.state?.runState || '').toUpperCase() === 'RUN_STATE_RUNNING' &&
          hasMatchingTags(c)
      );
      if (running?.id) {
        const shortId = String(running.id).slice(0, 8);
        return {
          ok: true,
          skipped: false,
          alreadyRunning: true,
          code: 'ALREADY_RUNNING',
          conversationId: String(running.id),
          workspaceRoot: absRoot,
          workspaceHash: wsHash,
          workspaceName: wsLabel,
          model: 'flash',
          summary: `「${wsLabel}」已有语义提炼会话正在运行（${shortId}），完成后待审提案将自动同步到收件箱。`
        };
      }
    }

    // 无论 ListConversations 是否返回 200，只要 60s 冷却期内刚拉起过且未确认完成/取消，均防连点重拉（防刚创建尚未进入 RUN_STATE_RUNNING 的索引延迟窗）
    const recent = recentSemanticEvolveLaunches.get(wsHash);
    if (recent && Math.abs(nowMs - recent.startedAt) < SEMANTIC_EVOLVE_COOLDOWN_MS) {
      const matchedRecent = listedConvs && recent.conversationId
        ? listedConvs.find((c) => String(c?.id || '') === recent.conversationId)
        : null;
      const recentRunState = String(matchedRecent?.state?.runState || '').toUpperCase();
      const confirmedEnded =
        Boolean(matchedRecent) &&
        ((recentRunState === 'RUN_STATE_IDLE' && Math.abs(nowMs - recent.startedAt) >= 15_000) ||
          recentRunState === 'RUN_STATE_CANCELLING');
      if (!confirmedEnded) {
        const shortId = String(recent.conversationId || '').slice(0, 8);
        return {
          ok: true,
          skipped: false,
          alreadyRunning: true,
          code: 'RECENTLY_LAUNCHED',
          conversationId: String(recent.conversationId || ''),
          workspaceRoot: absRoot,
          workspaceHash: wsHash,
          workspaceName: wsLabel,
          model: 'flash',
          summary: `刚刚已为「${wsLabel}」拉起语义提炼会话（${shortId || '进行中'}），请稍候查看收件箱结果。`
        };
      }
    }

    // 2) 组装确定性 Prompt 并调用 CreateConversation（固定轻量模型 flash，绝不走贵模型/3P 池）
    const pluginRoot = resolvePluginRootForEvolve(env);
    const promptText = buildSemanticEvolvePrompt({
      workspaceRoot: absRoot,
      skillPath: `${pluginRoot}/skills/evolve/SKILL.md`,
      cliPath: `${pluginRoot}/dist/evolution-cli.mjs`,
      sinceDays
    });
    const createBody = {
      title: `天工语义提炼：${wsLabel}`,
      model: 'flash',
      tags: [EVOLVE_CONVERSATION_TAG, wsTag],
      prompt: [{ text: promptText }]
    };

    const createRes = await callLocalConversationService(
      origin,
      token,
      'CreateConversation',
      createBody,
      { fetchImpl, timeoutMs: SEMANTIC_EVOLVE_CREATE_TIMEOUT_MS }
    );

    const newConvId = String(createRes.json?.conversation?.id || '').trim();
    if (!createRes.ok || !newConvId) {
      const detail = createRes.status ? `HTTP ${createRes.status}` : (createRes.text || '连接失败');
      return {
        ok: false,
        skipped: false,
        code: 'CREATE_FAILED',
        workspaceRoot: absRoot,
        workspaceHash: wsHash,
        workspaceName: wsLabel,
        summary: `拉起语义提炼会话失败（${detail}），请在对话窗口中手动输入 /evolve。`
      };
    }

    recentSemanticEvolveLaunches.set(wsHash, { conversationId: newConvId, startedAt: nowMs });
    if (recentSemanticEvolveLaunches.size > 64) {
      const oldestKey = recentSemanticEvolveLaunches.keys().next().value;
      if (oldestKey !== undefined) recentSemanticEvolveLaunches.delete(oldestKey);
    }

    try {
      appendEvent(
        {
          ts: nowMs,
          event: 'Sidecar',
          rule: 'evolution_semantic_evolve_launch',
          action: 'launch',
          conversationId: newConvId,
          target: wsLabel,
          reason: `已通过面板触发隔离轻量（flash）语义提炼会话（工作区 ${wsLabel}）`
        },
        { dataDir: resolvedDataDir }
      );
    } catch {
      // 审计日志 Fail-Open
    }

    const shortId = newConvId.slice(0, 8);
    return {
      ok: true,
      skipped: false,
      alreadyRunning: false,
      code: 'LAUNCHED',
      conversationId: newConvId,
      workspaceRoot: absRoot,
      workspaceHash: wsHash,
      workspaceName: wsLabel,
      model: 'flash',
      summary: `已为「${wsLabel}」拉起轻量语义提炼会话（flash · ${shortId}），完成后待审提案将自动同步到收件箱。`
    };
  } finally {
    semanticEvolveLaunchingWorkspaces.delete(wsHash);
  }
}
