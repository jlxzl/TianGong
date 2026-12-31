/**
 * Quota Guard - 轻量增量独立代码审查守卫（双出口：git commit + Stop）
 *
 * v2.0.0 精简设计原则（彻底去除字节偏移/行段覆盖/spill 取证死锁）：
 * 1. 自动排除生成文件与低风险元数据（openapi.json、*.gen.*、*.generated.*、锁文件、dist/**、纯文档/纯单测、版本元数据）；
 * 2. 仅统计本轮实际修改的实质业务文件（含本轮派出的可写子代理），绝不把工作区历史未提交脏树拖入拦截；
 * 3. 审查放行判据简单透明：最后一次实质改动后存在独立只读审查子代理（含暖机 send_message 复审）或审后仅做定点小修，立即放行；
 * 4. 双重防死循环护栏：同一批改动上限拦截 maxInterceptsPerBatch（默认 2 次），支持 #skip-review，低配额/自动化/子会话自动豁免，全链路 Fail-Open。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityRoot,
  isAutomationHookPayload,
  readQuotaSamples,
  readWorkflowChildrenFromParentSteps
} from '../../core/antigravity-db.mjs';
import { recordDailyReviewIntercept, recordDailyReviewOutcome } from '../../core/daily-review-stats.mjs';
import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { resolveRepoPrincipleDocPaths, resolveReviewChecklistPath } from '../../core/repo-tiangong.mjs';
import { resolveTestTiersPath } from '../../core/test-tiers.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../../core/ui-static-audit.mjs';
import { readInstalledVersion } from '../../core/updater.mjs';
import {
  classifyToolResult,
  isDefinitiveNoOpWriteFailure,
  toolCallKey
} from '../../core/tool-result.mjs';
import {
  hasEscapeHatch,
  inspectSubagentPromptMode,
  isConversationInWindDown,
  isDelegateHeader,
  isFrontendUiPath,
  isReadonlyReviewPrompt
} from './helpers.mjs';
import { collectReviewHygieneSummary, inspectGitCommitTargets } from './repo-hygiene-guard.mjs';
import {
  blockedEvolveProposalPath,
  confirmedProposalPath,
  hasBlockedFinalReply,
  isProposalPathMatch
} from '../../core/evolve-proposal-exemption.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  extractPathsFromTruncatedEdits,
  hydrateTruncatedTurnEntries,
  isScratchOrTempPath,
  isSubstantiveCodePath,
  parseToolArgsObject,
  readTranscriptTailEntries,
  resolveTranscriptPath,
  unwrapArray,
  unwrapBool,
  unwrapString
} from './live-verification-guard.mjs';
import { resolveUiCraftSkillPath } from './on-demand-inject.mjs';

export { confirmedProposalPath } from '../../core/evolve-proposal-exemption.mjs';

const DIRECT_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch'
]);

const BATCH_EDIT_TOOLS = new Set([
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const EXCLUDED_REVIEW_SUBAGENT_TYPES = new Set(['browser', 'desktop', 'tiangong:desktop', 'tiangong-desktop:desktop', 'image-generator', 'image_generator']);
const REVIEW_ROLE_RE = /(?:review(?:er)?|audit(?:or)?|verif(?:ier|ication)|recheck|bugbot|security[-_\s]?review|code[-_\s]?review|diff[-_\s]?review|审查|盲审|复核|复审|暗病|隐患|体检|核验|自审)/i;
const FIXER_ROLE_RE = /(?:^|[\s_-])fix(?:er)?(?:$|[\s_-\d])|修复(?:员|师|者)/i;
const REVIEW_PROMPT_RE = /(?:代码审查|独立审查|盲审|正交(?:对抗)?审查|复核|复审|排查.*(?:竞态|暗病|耦合|隐患|漏洞|缺陷)|skills\/review\/SKILL\.md|review-checklist\.md|code\s*review|blind\s*review|security\s*audit|audit\s+(?:the\s+)?(?:diff|changes|code))/i;
const EXPLICIT_REVIEW_DIRECTIVE_RE = /(?:代码审查|独立审查|盲审|正交(?:对抗)?审查|code\s*review|blind\s*review|security\s*audit|audit\s+(?:the\s+)?(?:diff|changes|code))/i;
const READONLY_REVIEW_EXPLICIT_PREFIX_RE = /^只读(?:代码)?(?:审查|复核|盲审)[：:\s]/;
export const REVIEW_ANTI_SYCOPHANCY_MARKER = '【天工审查防凑数护栏】';
export const REVIEW_ANTI_SYCOPHANCY_FOOTER =
  '\n【天工审查防凑数护栏】核查源码后若未发现同时满足四要素（级别与归属 + file:line + 可复现触发序列 + 真实运行时后果）的实质缺陷，直接回复「无阻断缺陷 / 通过」即为高质量审查；严禁为显得有用而硬凑 Minor、风格偏好或未经源码证实的假想隐患。';
const LOW_RISK_METADATA_JSON_FILES = new Set(['package.json', 'plugin.json']);
const LOW_RISK_METADATA_TOP_KEYS = new Set(['version', 'description', 'displayName', 'keywords', 'author', 'homepage', 'repository', 'bugs', 'license']);
const GENERATED_FILE_BASENAME_RE = /^(?:openapi|swagger)(?:\.[a-z0-9_-]+)?\.(?:json|ya?ml)$|^(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|cargo\.lock|go\.sum|composer\.lock|poetry\.lock|uv\.lock)$/i;
const GENERATED_FILE_SUFFIX_RE = /(?:\.(?:gen|generated|g|pb|pb2|designer|min)\.[a-z0-9]+|\.d\.ts\.map|\.js\.map|\.css\.map)$/i;
const GENERATED_DIR_RE = /(?:^|\/)(?:dist|build|out|coverage|\.next|\.nuxt|generated|__generated__|openapi-generated)\//i;
const READ_OR_SEARCH_TOOLS = new Set([
  'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'read_files', 'read_multiple_files', 'grep_search', 'find_by_name', 'list_dir', 'search_files',
  'mcp_agy-fast_fast_batch_search', 'fast_batch_search',
  'mcp_agy-fast_fast_read_slices', 'fast_read_slices',
  'mcp_agy-fast_fast_quick_outline', 'fast_quick_outline',
  'mcp_codegraph_codegraph_explore', 'codegraph_explore',
  'call_mcp_tool', 'run_command'
]);

const DEFAULT_MIN_SUBSTANTIVE_FILES = 3;
const DEFAULT_MIN_CHANGED_LINES = 60;
const DEFAULT_MAX_INTERCEPTS_PER_BATCH = 2;
const CHILD_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const CHILD_WRITE_TOOLS = new Set([...DIRECT_WRITE_TOOLS, ...BATCH_EDIT_TOOLS]);

/**
 * 判定路径是否为自动生成产物、锁文件或构建产物（默认免于触发/要求人工审查）
 */
export function isGeneratedCodePath(rawPath) {
  const clean = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!clean) return false;
  if (GENERATED_DIR_RE.test(clean)) return true;
  const base = basename(clean);
  if (GENERATED_FILE_BASENAME_RE.test(base)) return true;
  if (GENERATED_FILE_SUFFIX_RE.test(base)) return true;
  return false;
}

/**
 * 判定是否为低风险纯元数据 JSON（如仅更新 package.json / plugin.json 的 version 等字段）
 */
export function isLowRiskMetadataJsonPath(rawPath, writes = null) {
  const clean = String(rawPath || '').replace(/\\/g, '/').trim().toLowerCase();
  if (!clean) return false;
  const base = basename(clean);
  if (!LOW_RISK_METADATA_JSON_FILES.has(base)) return false;
  if (!Array.isArray(writes) || writes.length === 0) return true;
  const nonMetadataKeyRe = /"(?:scripts|dependencies|devDependencies|peerDependencies|optionalDependencies|exports|imports|bin|main|module|type|engines|hooks|mcpServers|permissions|contributes|activationEvents|files)"\s*:/;
  for (const w of writes) {
    const snippet = `${w?.target || ''}\n${w?.replacement || ''}`;
    if (!snippet.trim()) return false;
    if (nonMetadataKeyRe.test(snippet)) return false;
    const keys = [...snippet.matchAll(/"([A-Za-z0-9_$-]+)"\s*:/g)].map((m) => m[1]);
    if (keys.length === 0 || keys.some((k) => !LOW_RISK_METADATA_TOP_KEYS.has(k))) return false;
  }
  return true;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function resolvePluginRootDir() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [resolve(here, '..'), resolve(here, '..', '..', '..')];
    for (const root of candidates) {
      if (existsSync(join(root, 'skills', 'review', 'SKILL.md'))) return root;
    }
  } catch {
    // ignore
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong');
}

export function resolveReviewSkillPath() {
  return join(resolvePluginRootDir(), 'skills', 'review', 'SKILL.md').replace(/\\/g, '/');
}

function resolveTargetWorkspaceForReview(payload) {
  const candidates = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) candidates.push(payload.workspaceRoot.trim());
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) candidates.push(payload.cwd.trim());
  for (const raw of candidates) {
    try {
      const resolved = resolve(raw);
      if (existsSync(resolved)) return resolved;
    } catch {
      // ignore
    }
  }
  return candidates[0] || '';
}

export function resolveProjectChecklistPaths(payload) {
  const found = [];
  const seen = new Set();
  const wsCandidates = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) wsCandidates.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) wsCandidates.push(payload.workspaceRoot.trim());
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) wsCandidates.push(payload.cwd.trim());

  for (const ws of wsCandidates) {
    const picked = resolveReviewChecklistPath(ws);
    const pickedPath = typeof picked === 'string'
      ? picked
      : (picked && picked.exists && typeof picked.path === 'string' ? picked.path : '');
    if (!pickedPath) continue;
    const norm = pickedPath.replace(/\\/g, '/');
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(norm);
    }
  }
  return found;
}

export function resolveProjectPrincipleDocPaths(payload) {
  const found = [];
  const seen = new Set();
  const wsCandidates = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) wsCandidates.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) wsCandidates.push(payload.workspaceRoot.trim());
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) wsCandidates.push(payload.cwd.trim());

  for (const ws of wsCandidates) {
    for (const item of resolveRepoPrincipleDocPaths(ws)) {
      const norm = String(item?.path || '').replace(/\\/g, '/');
      if (!norm) continue;
      const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (!seen.has(key)) {
        seen.add(key);
        found.push(norm);
      }
    }
  }
  return found;
}

export function isGitCommitCommand(commandText) {
  return inspectGitCommitTargets(String(commandText || '')).length > 0;
}

function createPendingQueue() {
  const keyed = new Map();
  const ordered = [];
  return {
    enqueue(rawId, item) {
      const k = toolCallKey(rawId);
      if (k) keyed.set(k, item);
      else ordered.push(item);
    },
    take(rawId) {
      const k = toolCallKey(rawId);
      if (k && keyed.has(k)) {
        const val = keyed.get(k);
        keyed.delete(k);
        return val;
      }
      return ordered.length > 0 ? ordered.shift() : null;
    },
    drain() {
      const rest = [...keyed.values(), ...ordered];
      keyed.clear();
      ordered.length = 0;
      return rest;
    }
  };
}

function countTextLines(text) {
  const str = String(text ?? '');
  if (!str) return 0;
  return str.replace(/\r\n/g, '\n').split('\n').length;
}

function computeLcsLength(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    const ai = a[i - 1];
    curr[0] = 0;
    for (let j = 1; j <= n; j += 1) {
      if (ai === b[j - 1]) curr[j] = prev[j - 1] + 1;
      else curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

export function countChangedLines(target, replacement) {
  const before = String(target ?? '').replace(/\r\n/g, '\n');
  const after = String(replacement ?? '').replace(/\r\n/g, '\n');
  if (before === after) return 0;
  if (!before) return countTextLines(after);
  if (!after) return countTextLines(before);

  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length === 0) return midB.length;
  if (midB.length === 0) return midA.length;
  if (midA.length * midB.length <= 40000) {
    const lcs = computeLcsLength(midA, midB);
    return Math.max(midA.length - lcs, midB.length - lcs);
  }
  const counts = new Map();
  for (const line of midA) counts.set(line, (counts.get(line) || 0) + 1);
  let shared = 0;
  for (const line of midB) {
    const left = counts.get(line) || 0;
    if (left > 0) {
      shared += 1;
      counts.set(line, left - 1);
    }
  }
  return Math.max(midA.length - shared, midB.length - shared);
}

function countPatchChangedLines(patchText) {
  const lines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n');
  let changed = 0;
  for (const line of lines) {
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
      changed += 1;
    }
  }
  return changed || Math.min(20, lines.filter((l) => l.trim()).length);
}

function normalizeFileKey(rawPath) {
  const norm = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function normalizeRawFilePath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function toDisplayFileLabel(rawPath) {
  const norm = normalizeRawFilePath(rawPath);
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 2) return norm;
  return parts.slice(-2).join('/');
}

function resolveBrainConversationDirForReview(conversationId, appDataDir) {
  if (!conversationId || !/^[\w-]+$/.test(conversationId)) return '';
  return join(getAntigravityRoot(appDataDir), 'brain', conversationId);
}

export function isQualifyingReviewSubagentCall(args) {
  const typeName = unwrapString(args.TypeName ?? args.typeName).trim().toLowerCase();
  if (EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName)) return false;
  const role = unwrapString(args.Role ?? args.role).trim();
  const prompt = unwrapString(args.Prompt ?? args.prompt).trim();
  if (isDelegateHeader(prompt)) return false;
  if (REVIEW_ROLE_RE.test(role)) return true;
  if (REVIEW_PROMPT_RE.test(prompt)) return true;
  if (isReadonlyReviewPrompt(prompt)) return true;
  return false;
}

/**
 * 判定 invoke_subagent 调用是否需要自动补注「反顺从偏置 / 允许零发现」护栏尾注：
 * - 排除 browser / image-generator、[delegate] 胶水委派、空 Prompt 及已含护栏标记（幂等）
 * - 命中明确审查角色（Role）、显式「只读审查/复核/盲审：」前缀，或只读子代理（research / [readonly]）携带明确审查指令时补注
 * - 避免普通 [readonly] 查阅或提及 review-checklist.md 的非审查调研误追加
 */
export function shouldAttachReviewGuardrailFooter(args, { readOnly = false } = {}) {
  if (!args || typeof args !== 'object') return false;
  const typeName = unwrapString(args.TypeName ?? args.typeName).trim().toLowerCase();
  if (EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName)) return false;
  const rawPrompt = unwrapString(args.Prompt ?? args.prompt);
  const trimmedPrompt = rawPrompt.trim();
  if (!trimmedPrompt || rawPrompt.includes(REVIEW_ANTI_SYCOPHANCY_MARKER)) return false;
  if (isDelegateHeader(rawPrompt)) return false;
  const role = unwrapString(args.Role ?? args.role).trim();
  const isFixerRole = FIXER_ROLE_RE.test(role);
  if ((!isFixerRole && REVIEW_ROLE_RE.test(role)) || READONLY_REVIEW_EXPLICIT_PREFIX_RE.test(trimmedPrompt)) return true;
  return Boolean(!isFixerRole && (readOnly || isReadonlyReviewPrompt(rawPrompt)) && EXPLICIT_REVIEW_DIRECTIVE_RE.test(rawPrompt));
}

const MUTATING_REVIEWER_TOOLS = new Set([
  ...CHILD_WRITE_TOOLS,
  'mcp_agy-fast_fast_run_checks',
  'fast_run_checks',
  'mcp__agy-fast__fast_run_checks',
  'mcp_tiangong_tiangong_memory_save',
  'mcp_tiangong_tiangong_memory_update',
  'mcp_tiangong_tiangong_memory_forget',
  'memory_save',
  'memory_update',
  'memory_forget'
]);
const MUTATING_MCP_TOOL_NAME_RE = /(?:apply_edits|run_checks|memory_save|memory_update|memory_forget|dev_server_(?:start|stop|configure))/i;
const MUTATING_GIT_OUTPUT_FLAG_RE = /(?:^|[\s"'`])--output(?:=|\s|$)/i;

function isMutatingReviewerToolCall(tc) {
  const name = String(tc?.name || '').trim().toLowerCase();
  if (MUTATING_REVIEWER_TOOLS.has(name)) return true;
  if (name === 'call_mcp_tool') {
    const args = parseToolArgsObject(tc?.args ?? tc?.arguments);
    const toolName = unwrapString(args.ToolName ?? args.toolName ?? args.tool_name).trim();
    if (MUTATING_MCP_TOOL_NAME_RE.test(toolName)) return true;
  }
  if (name === 'run_command') {
    const args = parseToolArgsObject(tc?.args ?? tc?.arguments);
    const cmd = unwrapString(args.CommandLine ?? args.commandLine ?? args.command).trim();
    if (MUTATING_GIT_OUTPUT_FLAG_RE.test(cmd)) return true;
  }
  return false;
}

/**
 * 轻量核查子审查员转录：是否实际读过文件/执行过检索并产出了非空回复，且严禁执行修改类工具（不查逐行字节覆盖，零 spill 死锁）
 */
function verifyReviewSubagentCompleted(brainRoot, childId) {
  if (!brainRoot || !childId || !/^[\w-]+$/.test(childId)) return { ok: true, reason: 'no_transcript_fail_open' };
  const transcriptPath = join(brainRoot, childId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return { ok: true, reason: 'missing_transcript_fail_open' };
  let entries;
  try {
    entries = readTranscriptTailEntries(transcriptPath, CHILD_TRANSCRIPT_TAIL_BYTES);
  } catch {
    return { ok: true, reason: 'read_error_fail_open' };
  }
  if (!entries.length) return { ok: false, reason: 'empty_transcript' };

  let hasReadAction = false;
  let hasWriteMutation = false;
  let hasReply = false;
  for (const entry of entries) {
    if (entry?.type === 'PLANNER_RESPONSE') {
      const responseText = String(entry.response || entry.content || '').trim();
      if (responseText.length >= 8) hasReply = true;
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      for (const tc of calls) {
        const name = String(tc?.name || '').trim().toLowerCase();
        if (isMutatingReviewerToolCall(tc)) hasWriteMutation = true;
        if (READ_OR_SEARCH_TOOLS.has(name)) hasReadAction = true;
        if (name === 'send_message') {
          const msgArgs = parseToolArgsObject(tc?.args ?? tc?.arguments);
          if (unwrapString(msgArgs.Message ?? msgArgs.message).trim().length >= 2) hasReply = true;
        }
      }
    }
  }
  if (hasWriteMutation) return { ok: false, reason: 'reviewer_mutated_files' };
  if (!hasReadAction && !hasReply) return { ok: false, reason: 'reviewer_no_activity' };
  return { ok: true, reason: 'verified' };
}

function parseEntryTimestampMs(entry) {
  const raw = entry?.created_at ?? entry?.ts ?? entry?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function readChildWriteActions(brainRoot, childId, workspaceRoots = [], { minCreatedAtMs = 0 } = {}) {
  const writes = [];
  if (!brainRoot || !childId || !/^[\w-]+$/.test(childId)) return writes;
  const transcriptPath = join(brainRoot, childId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return writes;
  let entries;
  try {
    entries = readTranscriptTailEntries(transcriptPath, CHILD_TRANSCRIPT_TAIL_BYTES);
  } catch {
    return writes;
  }
  const batch = createPendingQueue();
  for (const entry of entries) {
    if (entry?.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
      const entryTs = parseEntryTimestampMs(entry);
      if (minCreatedAtMs > 0 && entryTs > 0 && entryTs < minCreatedAtMs) continue;
      for (const tc of entry.tool_calls) {
        const name = String(tc?.name || '').trim().toLowerCase();
        if (!CHILD_WRITE_TOOLS.has(name)) continue;
        const parsed = extractWriteToolMeta(name, tc.args || tc.arguments, workspaceRoots);
        if (!parsed.length) continue;
        batch.enqueue(tc.id ?? tc.tool_call_id ?? tc.toolCallId, { items: parsed });
      }
    } else if (entry?.type === 'TOOL_RESULT' || entry?.type === 'TOOL_RESPONSE' || entry?.type === 'GENERIC') {
      const item = batch.take(entry.tool_call_id ?? entry.toolCallId ?? entry.id);
      if (!item) continue;
      if (isDefinitiveNoOpWriteFailure(entry)) continue;
      for (const w of item.items) writes.push(w);
    }
  }
  for (const pending of batch.drain()) {
    for (const w of pending.items) writes.push(w);
  }
  return writes;
}

function extractWriteToolMeta(name, rawArgs, workspaceRoots = []) {
  const args = parseToolArgsObject(rawArgs);
  const results = [];
  if (DIRECT_WRITE_TOOLS.has(name)) {
    const rawPath = unwrapString(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.file_path ?? args.filePath);
    if (!rawPath || isScratchOrTempPath(rawPath)) return results;
    let changedLines = 0;
    const editsArr = unwrapArray(args.Edits ?? args.edits);
    if (editsArr.length > 0) {
      for (const e of editsArr) {
        if (e && typeof e === 'object') {
          changedLines += countChangedLines(unwrapString(e.Target ?? e.target ?? e.TargetContent), unwrapString(e.Replacement ?? e.replacement ?? e.ReplacementContent));
        }
      }
    } else if (args.Patch ?? args.patch) {
      changedLines = countPatchChangedLines(unwrapString(args.Patch ?? args.patch));
    } else if (args.Target !== undefined || args.target !== undefined || args.TargetContent !== undefined) {
      changedLines = countChangedLines(
        unwrapString(args.Target ?? args.target ?? args.TargetContent),
        unwrapString(args.Replacement ?? args.replacement ?? args.ReplacementContent)
      );
    } else {
      changedLines = countTextLines(unwrapString(args.Content ?? args.content ?? args.CodeContent));
    }
    results.push({
      path: normalizeRawFilePath(rawPath),
      lines: Math.max(1, changedLines),
      target: unwrapString(args.Target ?? args.target ?? args.TargetContent),
      replacement: unwrapString(args.Replacement ?? args.replacement ?? args.ReplacementContent ?? args.Content ?? args.content)
    });
    return results;
  }

  if (BATCH_EDIT_TOOLS.has(name)) {
    if (unwrapBool(args.dryRun)) return results;
    const editsArr = unwrapArray(args.edits);
    const cwd = unwrapString(args.cwd) || workspaceRoots[0] || '';
    if (editsArr.length > 0) {
      for (const entry of editsArr) {
        if (!entry || typeof entry !== 'object') continue;
        const relPath = unwrapString(entry.path);
        if (!relPath) continue;
        const fullPath = cwd && !isAbsolute(relPath) ? join(cwd, relPath) : relPath;
        if (isScratchOrTempPath(fullPath)) continue;
        let lines = 0;
        if (typeof entry.create === 'string') {
          lines = countTextLines(entry.create);
        } else if (Array.isArray(entry.hunks)) {
          for (const h of entry.hunks) {
            lines += countChangedLines(h?.target, h?.replacement);
          }
        }
        results.push({
          path: normalizeRawFilePath(fullPath),
          lines: Math.max(1, lines),
          target: Array.isArray(entry.hunks) ? entry.hunks.map((h) => h?.target || '').join('\n') : '',
          replacement: typeof entry.create === 'string'
            ? entry.create
            : (Array.isArray(entry.hunks) ? entry.hunks.map((h) => h?.replacement || '').join('\n') : '')
        });
      }
    } else {
      const generic = extractAppliedEditPathsFromGeneric(rawArgs);
      const fallback = generic.length ? generic : extractPathsFromTruncatedEdits(rawArgs);
      for (const p of fallback) {
        const fullPath = cwd && !isAbsolute(p) ? join(cwd, p) : p;
        if (!isScratchOrTempPath(fullPath)) {
          results.push({ path: normalizeRawFilePath(fullPath), lines: 12, target: '', replacement: '' });
        }
      }
    }
  }
  return results;
}

function loadKnownReviewSubagentIds(brainDir) {
  const known = new Set();
  if (!brainDir) return known;
  const subDir = join(brainDir, '.system_generated', 'subagents');
  if (!existsSync(subDir)) return known;
  try {
    for (const file of readdirSync(subDir)) {
      if (!file.endsWith('.json')) continue;
      const raw = readFileSync(join(subDir, file), 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const cid = String(parsed?.conversationId || parsed?.id || file.replace(/\.json$/, '')).trim();
      const role = String(parsed?.role || parsed?.name || '').trim();
      const typeName = String(parsed?.typeName || parsed?.type || '').trim().toLowerCase();
      if (!cid || EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName)) continue;
      if (REVIEW_ROLE_RE.test(role)) known.add(cid);
    }
  } catch {
    // Fail-Open
  }
  return known;
}

function extractCreatedSubagentId(resultText) {
  const text = String(resultText || '');
  const m = /"conversationId"\s*:\s*"([A-Za-z0-9_-]{8,})"/i.exec(text);
  return m ? m[1] : '';
}

/**
 * 分析当前用户轮次内的实质代码改动与独立审查状态（纯本轮增量，绝不拖入历史未提交脏树）
 */
export function analyzeCurrentTurnDailyReview(entries, {
  minSubstantiveFiles = DEFAULT_MIN_SUBSTANTIVE_FILES,
  minChangedLines = DEFAULT_MIN_CHANGED_LINES,
  conversationId = '',
  appDataDir,
  brainConvDir = '',
  workspaceRoots = [],
  proposalPath = ''
} = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const brainDir = brainConvDir || resolveBrainConversationDirForReview(conversationId, appDataDir);
  const brainRoot = brainDir ? dirname(brainDir) : (conversationId ? join(getAntigravityRoot(appDataDir), 'brain') : '');
  const derivedConvId = conversationId || (brainDir ? basename(brainDir) : '');
  const derivedAppDataDir = appDataDir || (brainRoot ? dirname(brainRoot) : undefined);
  const knownReviewerIds = loadKnownReviewSubagentIds(brainDir);

  let turnStartIdx = 0;
  for (let i = safeEntries.length - 1; i >= 0; i -= 1) {
    if (safeEntries[i]?.type === 'USER_INPUT') {
      turnStartIdx = i + 1;
      break;
    }
  }
  const turnUserEntry = turnStartIdx > 0 ? safeEntries[turnStartIdx - 1] : null;
  const rawTurnStartMs = parseEntryTimestampMs(turnUserEntry);
  const turnStartFloorMs = rawTurnStartMs > 0 ? Math.floor(rawTurnStartMs / 1000) * 1000 : 0;
  const turnEntries = safeEntries.slice(turnStartIdx);

  const writesByFile = new Map();
  let lastSubstantiveWriteIdx = -1;
  let totalSubstantiveLines = 0;
  let lastQualifyingReviewIdx = -1;
  const reviewSubagentIds = new Set();
  const postReviewFiles = new Set();
  let postReviewLines = 0;
  let hasVerifiedReview = false;
  const workflowCalls = [];
  const nonReviewerMessages = [];

  const isExemptPath = (rawPath, writesForPath = null) => {
    if (!rawPath) return true;
    if (proposalPath && isProposalPathMatch(rawPath, proposalPath, workspaceRoots)) return true;
    if (isGeneratedCodePath(rawPath)) return true;
    if (!isSubstantiveCodePath(rawPath)) return true;
    if (isLowRiskMetadataJsonPath(rawPath, writesForPath)) return true;
    return false;
  };

  const recordWrite = (w, idx) => {
    if (isExemptPath(w.path, [w])) return;
    const key = normalizeFileKey(w.path);
    let rec = writesByFile.get(key);
    if (!rec) {
      rec = { path: w.path, lines: 0, writes: [], firstWriteIdx: idx };
      writesByFile.set(key, rec);
    } else if (idx < rec.firstWriteIdx) {
      rec.firstWriteIdx = idx;
    }
    rec.lines += w.lines;
    rec.writes.push({ ...w, idx });
    totalSubstantiveLines += w.lines;
    if (idx > lastSubstantiveWriteIdx) lastSubstantiveWriteIdx = idx;
  };

  const pendingWrites = createPendingQueue();
  const pendingInvokes = createPendingQueue();

  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
      const entryStepIndex = Number.isInteger(Number(entry.step_index)) ? Math.trunc(Number(entry.step_index)) : null;
      for (const tc of entry.tool_calls) {
        const name = String(tc?.name || '').trim().toLowerCase();
        const rawArgs = tc?.args ?? tc?.arguments;

        if (DIRECT_WRITE_TOOLS.has(name) || BATCH_EDIT_TOOLS.has(name)) {
          const items = extractWriteToolMeta(name, rawArgs, workspaceRoots);
          if (items.length > 0) {
            pendingWrites.enqueue(tc.id ?? tc.tool_call_id ?? tc.toolCallId, { idx: i, items });
          }
          continue;
        }

        if (name === 'run_workflow') {
          workflowCalls.push({ idx: i, stepIndex: entryStepIndex });
          continue;
        }

        if (name === 'invoke_subagent') {
          const args = parseToolArgsObject(rawArgs);
          const isReview = isQualifyingReviewSubagentCall(args);
          const typeName = unwrapString(args.TypeName ?? args.typeName).trim().toLowerCase();
          pendingInvokes.enqueue(tc.id ?? tc.tool_call_id ?? tc.toolCallId, { idx: i, isReview, typeName });
          continue;
        }

        if (name === 'send_message') {
          const args = parseToolArgsObject(rawArgs);
          const recipient = unwrapString(args.Recipient ?? args.recipient).trim();
          if (recipient && (knownReviewerIds.has(recipient) || reviewSubagentIds.has(recipient))) {
            reviewSubagentIds.add(recipient);
            lastQualifyingReviewIdx = Math.max(lastQualifyingReviewIdx, i);
          } else if (recipient && /^[\w-]+$/.test(recipient)) {
            nonReviewerMessages.push({ idx: i, recipient });
          }
        }
      }
      continue;
    }

    if (entry.type === 'TOOL_RESULT' || entry.type === 'TOOL_RESPONSE' || entry.type === 'GENERIC') {
      const callId = entry.tool_call_id ?? entry.toolCallId ?? entry.id;
      const entryName = String(entry.name ?? entry.tool_name ?? '').trim().toLowerCase();
      const rawContent = String(entry.content ?? entry.result ?? '');
      const hasSubagentId = /"conversationId"\s*:\s*"[A-Za-z0-9_-]{8,}"/i.test(rawContent);
      const isExplicitInvoke = entryName === 'invoke_subagent' || hasSubagentId;
      const isExplicitWrite = DIRECT_WRITE_TOOLS.has(entryName) || BATCH_EDIT_TOOLS.has(entryName);

      if (!isExplicitInvoke) {
        const wPending = pendingWrites.take(callId);
        if (wPending) {
          if (!isDefinitiveNoOpWriteFailure(entry)) {
            for (const w of wPending.items) recordWrite(w, wPending.idx);
          }
          continue;
        }
      }

      if (!isExplicitWrite) {
        const invPending = pendingInvokes.take(callId);
        if (invPending) {
          const outcome = classifyToolResult(entry);
          const childId = extractCreatedSubagentId(rawContent);
          if (outcome === 'failed' || outcome === 'cancelled') continue;
          if (invPending.isReview) {
            if (childId) {
              reviewSubagentIds.add(childId);
              knownReviewerIds.add(childId);
            }
            lastQualifyingReviewIdx = Math.max(lastQualifyingReviewIdx, i);
          } else if (childId && !EXCLUDED_REVIEW_SUBAGENT_TYPES.has(invPending.typeName) && invPending.typeName !== 'research') {
            const mode = inspectSubagentPromptMode(brainRoot, childId);
            if (mode !== 'readonly') {
              const childWrites = readChildWriteActions(brainRoot, childId, workspaceRoots, { minCreatedAtMs: turnStartFloorMs });
              for (const cw of childWrites) recordWrite(cw, i);
            }
          }
        }
      }
    }
  }

  for (const wPending of pendingWrites.drain()) {
    for (const w of wPending.items) recordWrite(w, wPending.idx);
  }
  for (const invPending of pendingInvokes.drain()) {
    if (invPending.isReview) {
      lastQualifyingReviewIdx = Math.max(lastQualifyingReviewIdx, invPending.idx);
    }
  }

  // 跨轮 send_message 唤醒的历史 [delegate] 子代理本轮写入纳入审查统计
  if (nonReviewerMessages.length > 0 && brainRoot) {
    const seenRecipients = new Set();
    for (const msg of nonReviewerMessages) {
      if (knownReviewerIds.has(msg.recipient) || reviewSubagentIds.has(msg.recipient) || seenRecipients.has(msg.recipient)) continue;
      seenRecipients.add(msg.recipient);
      const mode = inspectSubagentPromptMode(brainRoot, msg.recipient);
      if (mode === 'readonly') continue;
      const childWrites = readChildWriteActions(brainRoot, msg.recipient, workspaceRoots, { minCreatedAtMs: turnStartFloorMs });
      for (const cw of childWrites) recordWrite(cw, msg.idx);
    }
  }

  // 本轮 run_workflow 派生的可写工作流子代理写入纳入审查统计（按最近前置 stepIndex 精确归属审前/审后）
  if (workflowCalls.length > 0 && derivedConvId && derivedAppDataDir && brainRoot) {
    const wfChildren = readWorkflowChildrenFromParentSteps(derivedConvId, { appDataDir: derivedAppDataDir });
    for (const child of wfChildren) {
      const cType = String(child.typeName || '').trim().toLowerCase();
      if (EXCLUDED_REVIEW_SUBAGENT_TYPES.has(cType) || cType === 'research') continue;
      let matched = null;
      if (Number.isInteger(child.stepIndex)) {
        let bestDist = Infinity;
        for (const wf of workflowCalls) {
          if (!Number.isInteger(wf.stepIndex)) continue;
          const dist = child.stepIndex - wf.stepIndex;
          if (dist >= 0 && dist <= 10 && dist < bestDist) {
            bestDist = dist;
            matched = wf;
          }
        }
        if (!matched) {
          let bestAbs = Infinity;
          for (const wf of workflowCalls) {
            if (!Number.isInteger(wf.stepIndex)) continue;
            const abs = Math.abs(child.stepIndex - wf.stepIndex);
            if (abs <= 10 && abs < bestAbs) {
              bestAbs = abs;
              matched = wf;
            }
          }
        }
      } else {
        matched = workflowCalls[workflowCalls.length - 1];
      }
      if (!matched) continue;
      const wfWrites = readChildWriteActions(brainRoot, child.conversationId, workspaceRoots, { minCreatedAtMs: turnStartFloorMs });
      for (const cw of wfWrites) recordWrite(cw, matched.idx);
    }
  }

  // 再按整文件聚合校验一次低风险 JSON 元数据豁免，并精确核算审后增量修改
  postReviewFiles.clear();
  postReviewLines = 0;
  for (const [key, rec] of writesByFile.entries()) {
    if (isLowRiskMetadataJsonPath(rec.path, rec.writes)) {
      totalSubstantiveLines = Math.max(0, totalSubstantiveLines - rec.lines);
      writesByFile.delete(key);
      continue;
    }
    if (lastQualifyingReviewIdx >= 0) {
      rec.reviewedBefore = rec.firstWriteIdx <= lastQualifyingReviewIdx;
      for (const w of rec.writes) {
        if (w.idx > lastQualifyingReviewIdx) {
          postReviewFiles.add(key);
          postReviewLines += w.lines;
        }
      }
    }
  }

  const substantiveFiles = [...writesByFile.values()].map((r) => r.path);
  const substantiveFileCount = substantiveFiles.length;
  const reachedThreshold =
    substantiveFileCount >= minSubstantiveFiles || totalSubstantiveLines >= minChangedLines;

  let reviewVerified = false;
  if (lastQualifyingReviewIdx >= 0) {
    if (reviewSubagentIds.size === 0) {
      reviewVerified = true;
    } else {
      for (const rid of reviewSubagentIds) {
        if (verifyReviewSubagentCompleted(brainRoot, rid).ok) {
          reviewVerified = true;
          break;
        }
      }
    }
  }
  hasVerifiedReview = reviewVerified;

  // 审后仅对已审文件做定向小修（未碰新文件且审后变动 < 行数阈值）自动放行，防止 2 轮后死循环
  const postReviewOnlyKnownFiles =
    postReviewFiles.size > 0 &&
    [...postReviewFiles].every((key) => writesByFile.get(key)?.reviewedBefore);
  const postReviewSmallFixExempt = Boolean(
    hasVerifiedReview &&
    postReviewOnlyKnownFiles &&
    postReviewLines < minChangedLines
  );

  const reviewCoversLatest = Boolean(
    hasVerifiedReview && (
      lastQualifyingReviewIdx >= lastSubstantiveWriteIdx ||
      postReviewSmallFixExempt
    )
  );

  const needsReview = Boolean(reachedThreshold && !reviewCoversLatest);
  const reasonCode = !reachedThreshold
    ? 'below_threshold'
    : (!needsReview
        ? (postReviewSmallFixExempt ? 'post_review_small_fix' : 'reviewed')
        : (lastQualifyingReviewIdx >= 0 && !hasVerifiedReview ? 'reviewer_invalid' : 'no_review_after_write'));
  const batchAnchor = createHash('sha256')
    .update(JSON.stringify({
      files: substantiveFiles.map(normalizeFileKey).sort(),
      lines: totalSubstantiveLines,
      lastWriteIdx: lastSubstantiveWriteIdx
    }))
    .digest('hex')
    .slice(0, 16);

  return {
    needsReview,
    reachedThreshold,
    hasSubstantiveWrite: substantiveFileCount > 0,
    reasonCode,
    hasVerifiedReview,
    reviewCoversLatest,
    postReviewSmallFixExempt,
    substantiveFileCount,
    substantiveFiles,
    totalSubstantiveLines,
    lastSubstantiveWriteIdx,
    lastQualifyingReviewIdx,
    reviewSubagentIds: [...reviewSubagentIds],
    batchAnchor
  };
}

function isLowQuotaProtected(conversationId, ctx, lastUserInput, modelName) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return false;
  if (hasEscapeHatch(lastUserInput, '#continue')) return false;
  try {
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    if (quota?.byok?.active) return false;
    return isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true, modelName });
  } catch {
    return false;
  }
}

function buildDailyReviewGateReason({
  exitKind,
  analysis,
  reviewSkillPath,
  checklistPaths,
  principleDocPaths = [],
  testTiersPath,
  uiAuditSummary,
  hygieneSummary,
  interceptIndex,
  maxIntercepts
}) {
  const fileLabels = analysis.substantiveFiles.slice(0, 8).map((p) => redactCredentialText(toDisplayFileLabel(p)));
  const moreFiles = analysis.substantiveFileCount > fileLabels.length
    ? ` 等共 ${analysis.substantiveFileCount} 个`
    : '';
  const header = exitKind === 'commit'
    ? `【天工日常代码审查门禁·提交前拦截】本轮已修改 ${analysis.substantiveFileCount} 个实质文件（约 ${analysis.totalSubstantiveLines} 行：${fileLabels.join('、')}${moreFiles}），尚未完成独立盲审。`
    : `【天工日常代码审查门禁·收尾拦截】本轮已修改 ${analysis.substantiveFileCount} 个实质文件（约 ${analysis.totalSubstantiveLines} 行：${fileLabels.join('、')}${moreFiles}），收尾前请完成独立盲审。`;

  const lines = [
    header,
    ...(analysis.reasonCode === 'reviewer_invalid'
      ? ['- 审查无效提示：检测到审查子代理存在越权修改或未实质执行只读审查（仅有委托不能证明完成），请重新派发纯只读审查员。']
      : []),
    `- 审查方式：派 1–3 名正交对抗只读子代理（invoke_subagent(TypeName="research", Model="flash")，Role 含审查/复核标识）对照当前 git diff 与上下游调用链盲审（自动生成文件如 openapi.json / *.gen.* / dist/ 免审）；审后修完若需复审，可直接 send_message 复用暖机审查员只看修复 diff（最多 2 轮收敛，第 2 轮仅阻断 Critical / 真实回归 / 安全绕过）。`,
    '- 反顺从偏置：派审时明示允许零发现直接回复「无阻断缺陷 / 通过」（禁为凑数硬挤 Minor 或风格建议），主会话仅修复有可复现触发序列与真实后果的实质缺陷。',
    `- 规范入口：${reviewSkillPath}`
  ];
  if (checklistPaths.length > 0) {
    lines.push(`- 项目自检清单：${checklistPaths.join('、')}`);
  }
  if (principleDocPaths.length > 0) {
    lines.push(`- 项目原则与威胁模型：${principleDocPaths.join('、')}（审规格取舍与安全边界时一并对照）`);
  }
  if (testTiersPath) {
    lines.push(`- 项目测试契约：${testTiersPath}`);
  }
  if (uiAuditSummary) {
    lines.push(uiAuditSummary);
  }
  if (hygieneSummary) {
    lines.push(hygieneSummary);
  }
  if (interceptIndex >= maxIntercepts) {
    lines.push('- 防死锁提示：本批已达上限提醒次数，下一轮确认核查无误即可直接放行（或消息附带 #skip-review 单次跳过）。');
  } else {
    lines.push('- 逃生口：若确需跳过本次审查，请在消息中附带 #skip-review。');
  }
  return redactCredentialText(lines.join('\n'));
}

function evaluateDailyReviewCore(exitKind, payload, ctx, { getHierarchy } = {}) {
  try {
    const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
    const qg = settings?.modules?.quotaGuard;
    const dr = qg?.dailyReview;
    if (!settings?.enabled || !qg?.enabled || dr?.enabled === false) return null;
    if (exitKind === 'commit' && dr?.commitGateEnabled === false) return null;
    if (exitKind === 'stop' && dr?.stopGateEnabled === false) return null;

    const conversationId = String(payload?.conversationId || '').trim();
    if (!conversationId) return null;
    if (isAutomationHookPayload(payload)) return null;

    const lastUserInput = String(payload?.lastUserInput || '');
    const skipReviewTag = hasEscapeHatch(lastUserInput, '#skip-review');

    const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
    if (hierarchy?.self?.isChild) return null;

    if (isLowQuotaProtected(conversationId, ctx, lastUserInput, payload?.modelName)) return null;

    const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
    if (!transcriptPath || !existsSync(transcriptPath)) return null;

    const rawEntries = readTranscriptTailEntries(transcriptPath);
    if (!rawEntries.length) return null;
    const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);

    const wsRoot = resolveTargetWorkspaceForReview(payload);
    const workspaceRoots = [
      ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
      payload?.workspaceRoot,
      payload?.cwd
    ].filter((p) => typeof p === 'string' && p.trim());

    const projectId = String(payload?.projectId || hierarchy?.self?.projectId || '');
    const isBlockedStop = exitKind === 'stop' && hasBlockedFinalReply(entries);
    const proposalPath = confirmedProposalPath(conversationId, projectId, { dataDir, appDataDir, now }) ||
      (isBlockedStop ? blockedEvolveProposalPath(conversationId, projectId, { dataDir, appDataDir, now }) : '');

    const minSubstantiveFiles = clampInt(dr?.minSubstantiveFiles, 1, 50, DEFAULT_MIN_SUBSTANTIVE_FILES);
    const minChangedLines = clampInt(dr?.minChangedLines, 10, 5000, DEFAULT_MIN_CHANGED_LINES);
    const maxIntercepts = clampInt(dr?.maxInterceptsPerBatch, 1, 5, DEFAULT_MAX_INTERCEPTS_PER_BATCH);

    const analysis = analyzeCurrentTurnDailyReview(entries, {
      minSubstantiveFiles,
      minChangedLines,
      conversationId,
      appDataDir,
      workspaceRoots,
      proposalPath
    });

    if (!analysis.reachedThreshold) return null;

    if (skipReviewTag) {
      recordDailyReviewOutcome('skippedByTag', {
        dataDir,
        now,
        onceKey: `${conversationId}::${analysis.batchAnchor}::skip`
      });
      return null;
    }

    const stateKey = `${conversationId}::dailyReviewBatch::${analysis.batchAnchor}`;
    const prev = getStateKey(stateKey, { dataDir, now }) || {};

    if (!analysis.needsReview) {
      recordDailyReviewOutcome(
        analysis.postReviewSmallFixExempt ? 'passedTargetedFix' : 'passedReviewed',
        {
          dataDir,
          now,
          onceKey: `${conversationId}::${exitKind}::${analysis.batchAnchor}::passed`
        }
      );
      return null;
    }

    const count = Number(prev.interceptCount || 0);
    if (count >= maxIntercepts) {
      recordDailyReviewOutcome('failOpenCapped', {
        dataDir,
        now,
        onceKey: `${conversationId}::${exitKind}::${analysis.batchAnchor}::capped`
      });
      return null;
    }

    const nextCount = count + 1;
    markStateKey(stateKey, {
      interceptCount: nextCount,
      lastExitKind: exitKind,
      lastInterceptAt: now
    }, { dataDir, now });

    // 可选前端 UI 静态扫描线索（Fail-Open）
    let uiAuditSummary = '';
    if (qg?.uiCraft?.enabled !== false && qg?.uiCraft?.staticAuditEnabled !== false) {
      const frontendFiles = analysis.substantiveFiles.filter((p) => isFrontendUiPath(p));
      if (frontendFiles.length > 0 && wsRoot) {
        try {
          const audit = auditFrontendFiles(frontendFiles, { workspaceRoot: wsRoot });
          if (audit?.findings?.length > 0) {
            uiAuditSummary = [
              `- 前端 UI 静态线索（UI Craft：${resolveUiCraftSkillPath()}）：`,
              formatUiAuditFindings(audit.findings.slice(0, 6))
            ].join('\n');
          }
        } catch {
          // Fail-Open
        }
      }
    }

    // 可选仓库卫生线索（Fail-Open）
    let hygieneSummary = '';
    try {
      hygieneSummary = collectReviewHygieneSummary(payload, analysis.substantiveFiles, ctx) || '';
    } catch {
      hygieneSummary = '';
    }

    const checklistPaths = resolveProjectChecklistPaths(payload);
    const principleDocPaths = resolveProjectPrincipleDocPaths(payload);
    const testTiersPath = wsRoot ? (resolveTestTiersPath(wsRoot)?.rel || '') : '';
    const reason = buildDailyReviewGateReason({
      exitKind,
      analysis,
      reviewSkillPath: resolveReviewSkillPath(),
      checklistPaths,
      principleDocPaths,
      testTiersPath,
      uiAuditSummary,
      hygieneSummary,
      interceptIndex: nextCount,
      maxIntercepts
    });

    const targetLabel = `${analysis.substantiveFileCount} files / ~${analysis.totalSubstantiveLines} lines`;
    recordDailyReviewIntercept(exitKind === 'commit' ? 'interceptedCommit' : 'interceptedStop', {
      dataDir,
      now,
      conversationId,
      batchKey: analysis.batchAnchor,
      attemptId: randomUUID(),
      version: readInstalledVersion(resolvePluginRootDir()),
      target: redactCredentialText(targetLabel),
      reason: `实质改动达到阈值（${targetLabel}）且尚未完成独立盲审`
    });

    return exitKind === 'commit'
      ? { decision: 'deny', reason }
      : { decision: 'continue', reason };
  } catch {
    return null;
  }
}

export function evaluateDailyReviewCommitGate(payload, _args, ctx, opts = {}) {
  return evaluateDailyReviewCore('commit', payload, ctx, opts);
}

export function evaluateDailyReviewStopGate(payload, ctx, opts = {}) {
  return evaluateDailyReviewCore('stop', payload, ctx, opts);
}

/**
 * PreInvocation 钩子接口保留为空操作快速短路（审查仅在 commit / Stop 真实出口触发，避免每轮扫描转录拖慢响应）
 */
export function evaluateDailyReviewPreInvocation() {
  return null;
}
