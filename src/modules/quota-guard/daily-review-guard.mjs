/**
 * Quota Guard - 日常非 Swarm 中大型实质改动双出口确定性审查守卫
 *
 * 职责与护栏：
 * 1. 出口 A（PreToolUse -> run_command）：仅当命令实际包含 `git commit` 时激活（非 commit 命令 <0.1ms 快速短路，零文件 IO）；
 *    若本轮非 Swarm 实质代码改动达到阈值（默认 >= 3 个实质文件或 >= 60 行变动）且最后改动后未派独立审查子代理，拦截提交并注入审查指引与项目清单路径。
 * 2. 出口 B（Stop）：覆盖「改完代码直接收尾、不准备 commit」的场景，采用同一套轨迹分析与放行判定。
 * 3. 防伪造与防死循环：
 *    - 严格要求独立审查子代理发生在实质改动之后，且 TypeName/Role/Prompt 明确具备审查意图（排除探索/查文档子代理与 browser/生图子代理）；
 *    - 审查后仅对已审文件做定向小修（未碰新实质文件且审后变动 < 行数阈值）自动放行，绝不陷入「审->修几行->再拦」死循环；
 *    - 同一写入锚点达到上限拦截次数（默认 2 次：第 2 次强化防敷衍提醒，第 3 次 Fail-Open 放行），绝不锁死用户。
 * 4. 精准避让：有归属的有效工程接管、非顶层子会话、定时自动化、低配额保护区（防与禁新派死锁）及用户 #skip-review。
 */

import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityRoot,
  isAutomationHookPayload,
  readQuotaSamples,
  readWorkflowChildrenFromParentSteps
} from '../../core/antigravity-db.mjs';
import {
  computeBlueprintHash,
  getActiveBlueprintPhases,
  resolveWorkspaceHintFromPayload,
  validateBlueprint
} from '../../core/blueprint.mjs';
import { inspectDailyReviewFileGaps, unverifiedReviewFiles } from '../../core/blueprint-evidence.mjs';
import { formatUncoveredGapLabel } from '../../core/daily-review-evidence.mjs';
import { recordDailyReviewIntercept, recordDailyReviewOutcome } from '../../core/daily-review-stats.mjs';
import { readInstalledVersion } from '../../core/updater.mjs';
import { REPO_REL, resolveReviewChecklistPath } from '../../core/repo-tiangong.mjs';
import { resolveTestTiersPath } from '../../core/test-tiers.mjs';
import { detectRedToGreenEvidence } from '../../core/test-receipts.mjs';
import { getStateKey, hasStateKey, loadState, markStateKey, updateStateKey } from '../../core/state.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../../core/ui-static-audit.mjs';
import {
  classifyToolResult,
  commandExitCode,
  extractBackgroundTaskId,
  isDefinitiveNoOpWriteFailure,
  parseBatchCheckReceipts,
  parseExplicitStepIndex,
  pendingToolBatch,
  resultHeader,
  toolCallKey
} from '../../core/tool-result.mjs';
import { hostTaskResult } from '../../core/verification-tasks.mjs';
import { hasEscapeHatch, isConversationInWindDown, isFrontendUiPath } from './helpers.mjs';
import { inspectSubagentPromptMode, isDelegateHeader, isReadonlyReviewPrompt } from './blueprint-guard.mjs';
import { collectReviewHygieneSummary, inspectGitCommitTargets } from './repo-hygiene-guard.mjs';
import {
  blockedEvolveProposalPath,
  confirmedProposalPath,
  hasBlockedFinalReply,
  isProposalPathMatch
} from '../../core/evolve-proposal-exemption.mjs';
import {
  classifyShellCommand,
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
import { resolveBoundActiveBlueprint, resolveUiCraftSkillPath } from './on-demand-inject.mjs';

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

const EXCLUDED_REVIEW_SUBAGENT_TYPES = new Set(['browser', 'image-generator', 'image_generator']);
const REVIEW_ROLE_RE = /(?:review(?:er)?|audit(?:or)?|verif(?:ier|ication)|recheck|bugbot|security[-_\s]?review|code[-_\s]?review|diff[-_\s]?review|审查|盲审|复核|复审|暗病|隐患|体检|核验|自审)/i;
const REVIEW_STRONG_PROMPT_RE = /(?:code[-_\s]?review|diff[-_\s]?review|blind[-_\s]?review|adversarial[-_\s]?review|review[-_\s]?checklist|security[-_\s]?audit|\b(?:re-?review|review|audit)\b.{0,36}\b(?:code|changes?|patch|diff|implementation|fixes)\b|审查(?:本次|代码|改动|变更|隐患|暗病)|独立(?:审查|盲审)|盲审|复审|复核(?:改动|变更|代码)|排查(?:隐患|暗病))/i;

// 严格白名单区分纯静态数据/清单/语言包元数据 JSON（不单独凑齐「文件数」代码审查门槛；行数仍计入 totalChangedLines，>= 60 行照常触发）：
// 1. 纯 i18n/语言包（locale/*.json 等）、纯插件目录清单（.claude-plugin|antigravity-plugin 下的 marketplace/plugin.json）、
//    白名单数据文件（.tiangong/repo-watch.json、.tiangong/memory.json）与宿主插件启停清单（.gemini/config/plugins.json）；
// 2. package.json / plugin.json 若存在高危可执行键（scripts/postinstall/dependencies/hooks/mcpServers/bin/exports/main）则仍按实质代码计入，
//    仅当改动的 editSpans 明确只涉及纯版本号/描述/关键词等元数据时降权。
const STRICT_LOW_RISK_JSON_RE = /(?:^|\/)(?:(?:locale|locales|i18n|lang|langs|translations)\/[^/]+|(?:\.claude-plugin|\.antigravity-plugin)\/(?:marketplace|plugin)|\.gemini\/config\/plugins|\.tiangong\/(?:repo-watch|memory))\.json$/i;
const CONDITIONAL_MANIFEST_JSON_RE = /(?:^|\/)(?:package|plugin)\.json$/i;
const SENSITIVE_MANIFEST_KEY_RE = /"(?:scripts|preinstall|install|postinstall|prepare|dependencies|devDependencies|peerDependencies|optionalDependencies|overrides|resolutions|bin|main|module|exports|imports|hooks|mcpServers|commands|env|type)"\s*:/i;
const DEFAULT_MIN_FILE_TRIGGER_LINES = 15;

export function isLowRiskMetadataJsonPath(rawPath, writes = null) {
  const norm = normalizeRawFilePath(rawPath);
  if (!norm) return false;
  if (STRICT_LOW_RISK_JSON_RE.test(norm)) return true;
  if (CONDITIONAL_MANIFEST_JSON_RE.test(norm)) {
    if (!Array.isArray(writes) || writes.length === 0) return false;
    for (const w of writes) {
      if (!w || w.isCreate || w.opaque || !Array.isArray(w.editSpans) || w.editSpans.length === 0) return false;
      for (const span of w.editSpans) {
        if (SENSITIVE_MANIFEST_KEY_RE.test(String(span?.target || '')) || SENSITIVE_MANIFEST_KEY_RE.test(String(span?.replacement || ''))) {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

function hasReviewAssignment(text) {
  if (/(?:无需|不是|不必|不要|不做|不需要)\s*(?:代码|独立)?(?:审查|复核|复审|盲审|核查|核对|核验|审计|补读|补证|补审|补查)/.test(text)) return false;
  return REVIEW_STRONG_PROMPT_RE.test(text) ||
    (/(?:审查|复核|核查|核对|核验|审计|检查|补读|补证|补审|补查|review|audit|verify|recheck)/i.test(text) && /(?:改动|变更|修改|修复|补丁|行段|代码|差异|回归|缺陷|漏洞|git\s+diff)/i.test(text));
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return envRoot.replace(/\\/g, '/');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

export function resolveReviewSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/review/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'review', 'SKILL.md').replace(/\\/g, '/');
}

function resolveTargetWorkspaceForReview(payload, analysis) {
  const candidates = [];
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) candidates.push(resolve(payload.cwd.trim()));
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(resolve(p.trim()));
    }
  }
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  if (wsHint) candidates.push(resolve(wsHint));

  const written = Array.isArray(analysis?.substantiveFiles) ? analysis.substantiveFiles : [];
  for (const file of written) {
    const s = String(file || '').trim();
    if (!s || (!/^[A-Za-z]:[\\/]|^\//.test(s) && !isAbsolute(s))) continue;
    const absFile = resolve(s);
    for (const root of candidates) {
      const rel = relative(root, absFile);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return root;
    }
  }
  return candidates[0] || '';
}
function resolveVerificationCliPath() {
  const root = resolvePluginRootDir();
  for (const rel of ['dist/blueprint-cli.mjs', 'dist/verification-cli.mjs']) {
    const candidate = `${root}/${rel}`;
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function resolveProjectTestTiersPaths(payload) {
  const dirs = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) dirs.push(p.trim());
    }
  }
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  if (wsHint) dirs.push(wsHint);
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) dirs.push(payload.cwd.trim());

  const found = [];
  const seen = new Set();
  for (const dir of dirs) {
    const res = resolveTestTiersPath(resolve(dir));
    if (res.exists && res.path) {
      const norm = res.path.replace(/\\/g, '/');
      if (!seen.has(norm)) {
        seen.add(norm);
        found.push(norm);
      }
    }
  }
  return found;
}

/**
 * 探测工作区中已存在的项目级审查自检清单（.tiangong/policy.json 指定的路径、.tiangong/review-checklist.md 与 docs/review-checklist.md）
 */
export function resolveProjectChecklistPaths(payload) {
  const dirs = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) dirs.push(p.trim());
    }
  }
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  if (wsHint) dirs.push(wsHint);
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) dirs.push(payload.cwd.trim());

  const found = [];
  const seen = new Set();
  for (const dir of dirs) {
    const absDir = resolve(dir);
    const configured = resolveReviewChecklistPath(absDir);
    const candidates = [
      ...(configured.exists ? [configured.path] : []),
      join(absDir, REPO_REL.reviewChecklist),
      join(absDir, 'docs', 'review-checklist.md')
    ];
    for (const candidate of candidates) {
      const norm = candidate.replace(/\\/g, '/');
      if (!seen.has(norm) && existsSync(candidate)) {
        seen.add(norm);
        found.push(norm);
      }
    }
  }
  return found;
}

/**
 * 极速判定命令文本是否包含真实执行的 `git commit`（复用 repo-hygiene-guard 单一解析真源）
 */
export function isGitCommitCommand(commandText) {
  return inspectGitCommitTargets(commandText).length > 0;
}

function countTextLines(text) {
  const s = String(text || '');
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

const MAX_LCS_LINES = 200;

function computeLcsLength(aLines, aStart, aLen, bLines, bStart, bLen) {
  let prev = new Int32Array(bLen + 1);
  let curr = new Int32Array(bLen + 1);
  for (let i = 1; i <= aLen; i += 1) {
    const aLine = aLines[aStart + i - 1];
    curr[0] = 0;
    for (let j = 1; j <= bLen; j += 1) {
      if (aLine === bLines[bStart + j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        const up = prev[j];
        const left = curr[j - 1];
        curr[j] = up >= left ? up : left;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bLen];
}

/**
 * 计算两段文本之间的真实变更行数（防 edit_file 锚点上下文放大行数，同时防大块重排低估）：
 * 1. 先逐行剥离完全相同的公共前缀与公共后缀；
 * 2. 中间差异段 <= 200 行时用 O(N*M) 滚动数组 LCS 精确扣除有序保留行；
 * 3. 超大差异段（> 200 行）退回线性频次差并按实际涉及规模下界兜底，避免大块重排漏检。
 */
export function countChangedLines(target, replacement) {
  const rawA = String(target || '');
  const rawB = String(replacement || '');
  if (!rawA && !rawB) return 1;
  if (!rawA) return countTextLines(rawB);
  if (!rawB) return countTextLines(rawA);
  if (rawA === rawB) return 0;

  const aLines = rawA.split(/\r?\n/);
  const bLines = rawB.split(/\r?\n/);

  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMidLen = aLines.length - prefix - suffix;
  const bMidLen = bLines.length - prefix - suffix;
  if (aMidLen === 0 && bMidLen === 0) return 0;
  if (aMidLen === 0) return bMidLen;
  if (bMidLen === 0) return aMidLen;

  if (aMidLen <= MAX_LCS_LINES && bMidLen <= MAX_LCS_LINES) {
    const lcs = computeLcsLength(aLines, prefix, aMidLen, bLines, prefix, bMidLen);
    return Math.max(1, Math.max(aMidLen - lcs, bMidLen - lcs));
  }

  // 超 200 行大差异块：按线性 multiset 差 + 重排位置偏移计数取较大值，既 O(N) 又防重排低估
  const freq = new Map();
  for (let i = prefix; i < aLines.length - suffix; i += 1) {
    const line = aLines[i];
    freq.set(line, (freq.get(line) || 0) + 1);
  }
  let overlap = 0;
  for (let i = prefix; i < bLines.length - suffix; i += 1) {
    const line = bLines[i];
    const left = freq.get(line) || 0;
    if (left > 0) {
      overlap += 1;
      freq.set(line, left - 1);
    }
  }
  let alignedMatches = 0;
  const cmpLen = Math.min(aMidLen, bMidLen);
  for (let i = 0; i < cmpLen; i += 1) {
    if (aLines[prefix + i] === bLines[prefix + i]) alignedMatches += 1;
  }
  const multisetDiff = Math.max(aMidLen - overlap, bMidLen - overlap);
  const positionalDiff = Math.max(aMidLen, bMidLen) - alignedMatches;
  if (multisetDiff >= 60) return multisetDiff;
  return Math.max(1, multisetDiff, Math.min(positionalDiff, Math.max(aMidLen, bMidLen)));
}

function countPatchChangedLines(patchText) {
  let count = 0;
  for (const line of String(patchText || '').split(/\r?\n/)) {
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
      count += 1;
    }
  }
  return Math.max(1, count);
}

function normalizeFileKey(rawPath) {
  const path = normalizeRawFilePath(rawPath);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function normalizeRawFilePath(rawPath) {
  return String(rawPath || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
}

function toDisplayFileLabel(rawPath) {
  const norm = redactCredentialText(rawPath).trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/') || basename(norm);
  return parts.slice(-2).join('/');
}

function resolveBrainConversationDirForReview(transcriptPath, conversationId, appDataDir) {
  if (transcriptPath) {
    const logsDir = dirname(transcriptPath);
    const sysGenDir = dirname(logsDir);
    if (basename(logsDir) === 'logs' && basename(sysGenDir) === '.system_generated') {
      return dirname(sysGenDir);
    }
  }
  if (conversationId) {
    return join(getAntigravityRoot(appDataDir), 'brain', conversationId);
  }
  return '';
}

function loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir) {
  const ids = new Set();
  const brainConvDir = resolveBrainConversationDirForReview(transcriptPath, conversationId, appDataDir);
  if (!brainConvDir) return ids;

  const subDir = join(brainConvDir, '.system_generated', 'subagents');
  if (!existsSync(subDir)) return ids;
  const brainRoot = dirname(brainConvDir);
  let files = [];
  try {
    files = readdirSync(subDir).filter((f) => f.endsWith('.json'));
  } catch {
    return ids;
  }
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(subDir, file), 'utf8').replace(/^\uFEFF/, ''));
      const cid = String(parsed?.conversationId || parsed?.conversation_id || file.slice(0, -5)).trim();
      if (!cid) continue;
      const desc = parsed?.subagentDescriptor && typeof parsed.subagentDescriptor === 'object'
        ? parsed.subagentDescriptor
        : {};
      const typeName = String(desc.typeName || parsed?.typeName || parsed?.type || '').trim().toLowerCase();
      const role = String(desc.role || parsed?.role || '').trim();
      if (EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName) || typeName === 'worker') continue;
      const promptMode = inspectSubagentPromptMode(brainRoot, cid);
      if (promptMode === 'delegate') continue;
      if (typeName === 'self' && promptMode !== 'readonly') continue;
      if (REVIEW_ROLE_RE.test(role) || REVIEW_ROLE_RE.test(typeName)) {
        ids.add(cid);
      }
    } catch {
      // 忽略损坏子代理元数据
    }
  }
  return ids;
}

function isQualifyingReviewSubagentCall(args) {
  const typeName = unwrapString(args.TypeName ?? args.typeName).trim().toLowerCase();
  if (!typeName || EXCLUDED_REVIEW_SUBAGENT_TYPES.has(typeName)) return false;

  const role = unwrapString(args.Role ?? args.role).trim();
  const prompt = unwrapString(args.Prompt ?? args.prompt).trim();
  if (prompt.length < 20 || isDelegateHeader(prompt) || !hasReviewAssignment(prompt)) return false;
  if (typeName === 'self') {
    return isReadonlyReviewPrompt(prompt);
  }
  return typeName === 'research' || REVIEW_ROLE_RE.test(typeName) || REVIEW_ROLE_RE.test(role);
}

const CREATED_SUBAGENT_ID_RE = /Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([\w-]+)"/;
const PARENT_MESSAGE_SENDER_RE = /\[Message\][\s\S]*?\bsender=([\w-]+)/;

function extractWriteToolMeta(toolName, rawArgs) {
  let lower = String(toolName || '').trim().toLowerCase();
  let args = parseToolArgsObject(rawArgs);
  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName).trim().toLowerCase();
    if (!/^(?:fast_)?apply_edits$/i.test(innerTool)) return null;
    args = parseToolArgsObject(args.Arguments ?? args.arguments);
    lower = 'fast_apply_edits';
  }
  if (DIRECT_WRITE_TOOLS.has(lower)) {
    return { isBatchEdit: false, bestEffort: false, hasVerify: false };
  }
  if (BATCH_EDIT_TOOLS.has(lower)) {
    if (unwrapBool(args.dryRun)) return null;
    return {
      isBatchEdit: true,
      bestEffort: unwrapBool(args.bestEffort),
      hasVerify: Boolean(unwrapString(args.verify).trim())
    };
  }
  return null;
}

function readChildWriteActions(brainRoot, cid) {
  if (!brainRoot || !cid || !/^[\w-]+$/.test(cid)) return [];
  const childTranscript = join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(childTranscript)) return [];
  try {
    const raw = readTranscriptTailEntries(childTranscript);
    if (!raw.length) return [];
    const hydrated = hydrateTruncatedTurnEntries(raw, childTranscript);
    const out = [];
    let batch = pendingToolBatch([]);
    for (const entry of hydrated) {
      if (!entry || typeof entry !== 'object') continue;
      const typeUpper = String(entry.type || '').toUpperCase();
      const at = Date.parse(entry.created_at || '');
      if (typeUpper === 'TRANSCRIPT_GAP') {
        batch.discardUnnumbered();
        continue;
      }
      if (typeUpper === 'GENERIC') {
        const paired = batch.take(entry);
        if (
          paired?.writeMeta &&
          (!Number.isFinite(at) || !Number.isFinite(paired.tsMs) || at >= paired.tsMs) &&
          isDefinitiveNoOpWriteFailure(entry, paired.writeMeta)
        ) {
          for (const rec of paired.records) rec.failed = true;
          continue;
        }
        if (
          paired?.isTruncatedBatchEdit &&
          (!Number.isFinite(at) || !Number.isFinite(paired.tsMs) || at >= paired.tsMs) &&
          typeof entry.content === 'string' &&
          entry.content.includes('Applied edits to ')
        ) {
          for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
            out.push({ path: p, lines: 12, isCreate: false, opaque: true, editSpans: [], at: Number.isFinite(at) ? at : 0, failed: false });
          }
        }
        continue;
      }
      if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
      const batchCalls = [];
      for (const tc of entry.tool_calls) {
        const slot = {
          callKey: toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId),
          tsMs: at,
          writeMeta: null,
          isTruncatedBatchEdit: false,
          records: []
        };
        batchCalls.push(slot);
        if (!tc || typeof tc !== 'object' || !tc.name) continue;
        const rawArgs = tc.args ?? tc.arguments ?? tc.input;
        slot.writeMeta = extractWriteToolMeta(tc.name, rawArgs);
        const acts = extractDailyReviewActions(tc.name, rawArgs, new Set());
        for (const act of acts) {
          if (act.type === 'truncated_batch_edit') {
            slot.isTruncatedBatchEdit = true;
          } else if (act.type === 'write') {
            const rec = { ...act, at: Number.isFinite(at) ? at : 0, failed: false };
            out.push(rec);
            slot.records.push(rec);
          }
        }
      }
      batch = pendingToolBatch(batchCalls);
    }
    return out.filter((x) => !x.failed);
  } catch {
    return [];
  }
}

function discoverSubagentDelegatesFromMetadata(brainConvDir, minStepIndex, lastUserTsMs = 0) {
  const out = [];
  if (!brainConvDir) return out;
  const brainRoot = dirname(brainConvDir);
  const seenIds = new Set();
  const subDir = join(brainConvDir, '.system_generated', 'subagents');
  if (existsSync(subDir)) {
    try {
      for (const file of readdirSync(subDir).filter((f) => f.endsWith('.json'))) {
        let parsed = null;
        try { parsed = JSON.parse(readFileSync(join(subDir, file), 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
        const cid = String(parsed?.conversationId || parsed?.conversation_id || file.slice(0, -5)).trim();
        if (!cid || seenIds.has(cid)) continue;
        const desc = parsed?.subagentDescriptor && typeof parsed.subagentDescriptor === 'object' ? parsed.subagentDescriptor : {};
        const typeName = String(desc.typeName || parsed?.typeName || parsed?.type || '').trim().toLowerCase();
        if (typeName !== 'self') continue;
        if (inspectSubagentPromptMode(brainRoot, cid) === 'readonly') continue;
        seenIds.add(cid);
        const spawnStep = parsed?.spawnStepIndex != null && Number.isFinite(Number(parsed.spawnStepIndex))
          ? Number(parsed.spawnStepIndex)
          : null;
        const spawnedEarlier = spawnStep !== null && Number.isFinite(minStepIndex) && spawnStep < minStepIndex;
        if (spawnedEarlier) {
          // 跨轮唤醒的历史 [delegate] 子代理：仅当其转录在本轮有新增修改时才纳入，并按 lastUserTsMs 过滤旧写入
          const childTranscript = join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
          if (!lastUserTsMs || !existsSync(childTranscript)) continue;
          try {
            if (statSync(childTranscript).mtimeMs < lastUserTsMs) continue;
          } catch {
            continue;
          }
          out.push({ cid, spawnStep, minWriteAt: lastUserTsMs });
          continue;
        }
        out.push({ cid, spawnStep, minWriteAt: 0 });
      }
    } catch {
      // Fail-Open
    }
  }

  // 补充扫描本轮通过 run_workflow 派生的可写工作流子代理，避免经工作流修改业务源码绕过日常盲审
  try {
    const parentConvId = basename(brainConvDir);
    const derivedAppDataDir = dirname(brainRoot);
    const wfChildren = readWorkflowChildrenFromParentSteps(parentConvId, { appDataDir: derivedAppDataDir });
    const recentWf = wfChildren
      .filter((w) => {
        if (!w?.conversationId || seenIds.has(w.conversationId)) return false;
        if (w.stepIndex !== null && Number.isFinite(minStepIndex) && w.stepIndex < minStepIndex) return false;
        return true;
      })
      .slice(-120);
    const scanDeadline = Date.now() + 1500;
    for (const w of recentWf) {
      if (Date.now() > scanDeadline) break;
      if (inspectSubagentPromptMode(brainRoot, w.conversationId) === 'readonly') continue;
      seenIds.add(w.conversationId);
      const isConfirmedCurrentTurn = w.stepIndex !== null && Number.isFinite(minStepIndex) && w.stepIndex >= minStepIndex;
      out.push({
        cid: w.conversationId,
        spawnStep: w.stepIndex,
        minWriteAt: isConfirmedCurrentTurn ? 0 : Math.max(0, (lastUserTsMs || 0) - 1500),
        isWorkflow: true
      });
    }
  } catch {
    // Fail-Open
  }
  return out;
}

function isKnownDelegateSelfMetadata(brainConvDir, brainRoot, cid) {
  if (!brainConvDir || !brainRoot || !cid || !/^[\w-]+$/.test(cid)) return false;
  const metaPath = join(brainConvDir, '.system_generated', 'subagents', `${cid}.json`);
  if (!existsSync(metaPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, ''));
    const desc = parsed?.subagentDescriptor && typeof parsed.subagentDescriptor === 'object' ? parsed.subagentDescriptor : {};
    const typeName = String(desc.typeName || parsed?.typeName || parsed?.type || '').trim().toLowerCase();
    if (typeName !== 'self') return false;
    return inspectSubagentPromptMode(brainRoot, cid) !== 'readonly';
  } catch {
    return false;
  }
}

function extractDailyReviewActions(toolName, rawArgs, knownReviewSubagentIds) {
  const lower = String(toolName || '').trim().toLowerCase();
  const args = parseToolArgsObject(rawArgs);
  const actions = [];

  if (DIRECT_WRITE_TOOLS.has(lower)) {
    const p = unwrapString(
      args.Path ?? args.path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path ?? args.filePath
    );
    if (!p) return actions;

    let lines = 0;
    let isCreate = false;
    let opaque = false;
    const editSpans = [];
    if (lower === 'edit_file') {
      const edits = unwrapArray(args.Edits ?? args.edits);
      if (edits.length > 0) {
        for (const item of edits) {
          const target = unwrapString(item?.Target ?? item?.target);
          const replacement = unwrapString(item?.Replacement ?? item?.replacement);
          const delta = countChangedLines(target, replacement);
          lines += delta;
          if (delta > 0) editSpans.push({ target, replacement });
        }
      } else {
        const target = unwrapString(args.Target ?? args.target);
        const replacement = unwrapString(args.Replacement ?? args.replacement);
        lines = countChangedLines(target, replacement);
        if (lines > 0) editSpans.push({ target, replacement });
      }
    } else if (lower === 'write_file' || lower === 'write_to_file') {
      isCreate = true;
      lines = Math.max(1, countTextLines(unwrapString(args.Content ?? args.content ?? args.CodeContent)));
    } else if (lower === 'replace_file_content') {
      const target = unwrapString(args.TargetContent ?? args.targetContent);
      const replacement = unwrapString(args.ReplacementContent ?? args.replacementContent);
      lines = countChangedLines(target, replacement);
      if (lines > 0) editSpans.push({ target, replacement });
    } else if (lower === 'multi_replace_file_content') {
      const chunks = unwrapArray(args.ReplacementChunks ?? args.replacementChunks);
      if (chunks.length > 0) {
        for (const ch of chunks) {
          const target = unwrapString(ch?.TargetContent ?? ch?.targetContent);
          const replacement = unwrapString(ch?.ReplacementContent ?? ch?.replacementContent);
          const delta = countChangedLines(target, replacement);
          lines += delta;
          if (delta > 0) editSpans.push({ target, replacement });
        }
      } else {
        opaque = true;
        lines = 10;
      }
    } else if (lower === 'apply_patch' || lower === 'patch_file') {
      opaque = true;
      lines = countPatchChangedLines(unwrapString(args.Patch ?? args.patch ?? args.Content ?? args.content));
    } else {
      opaque = true;
      lines = 10;
    }

    const safeLines = Math.max(0, lines);
    if (safeLines > 0) {
      actions.push({ type: 'write', path: p, lines: safeLines, isCreate, opaque, editSpans });
    }
    return actions;
  }

  if (BATCH_EDIT_TOOLS.has(lower)) {
    if (unwrapBool(args.dryRun)) return actions;
    const cwd = unwrapString(args.cwd);
    const edits = unwrapArray(args.edits);
    let sawPath = false;
    if (edits.length > 0) {
      for (const item of edits) {
        if (!item || typeof item !== 'object') continue;
        const rawP = unwrapString(item.path ?? item.Path ?? item.filePath);
        if (!rawP) continue;
        sawPath = true;
        const fullPath = cwd && !/^[A-Za-z]:[\\/]|^\//.test(rawP) ? `${cwd}/${rawP}` : rawP;
        let lines = 0;
        let isCreate = false;
        let opaque = false;
        const editSpans = [];
        if (typeof item.create === 'string') {
          isCreate = true;
          lines = Math.max(1, countTextLines(item.create));
        } else if (Array.isArray(item.hunks) && item.hunks.length > 0) {
          for (const h of item.hunks) {
            const target = unwrapString(h?.target);
            const replacement = unwrapString(h?.replacement);
            const delta = countChangedLines(target, replacement);
            lines += delta;
            if (delta > 0) editSpans.push({ target, replacement });
          }
        } else {
          opaque = true;
          lines = 10;
        }
        if (lines > 0) {
          actions.push({ type: 'write', path: fullPath, lines, isCreate, opaque, editSpans });
        }
      }
    } else if (typeof args.edits === 'string' && args.edits.trim()) {
      for (const p of extractPathsFromTruncatedEdits(args.edits, cwd)) {
        sawPath = true;
        actions.push({ type: 'write', path: p, lines: 12, isCreate: false, opaque: true, editSpans: [] });
      }
      if (!sawPath) {
        actions.push({ type: 'truncated_batch_edit' });
      }
    }
    return actions;
  }

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName);
    if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
      const innerArgs = parseToolArgsObject(args.Arguments ?? args.arguments);
      if (!unwrapBool(innerArgs.dryRun)) {
        const cwd = unwrapString(innerArgs.cwd);
        const innerEdits = unwrapArray(innerArgs.edits);
        if (innerEdits.length > 0) {
          for (const item of innerEdits) {
            const rawP = unwrapString(item?.path ?? item?.Path);
            if (!rawP) continue;
            const fullPath = cwd && !/^[A-Za-z]:[\\/]|^\//.test(rawP) ? `${cwd}/${rawP}` : rawP;
            let lines = 0;
            let isCreate = false;
            let opaque = false;
            const editSpans = [];
            if (typeof item?.create === 'string') {
              isCreate = true;
              lines = Math.max(1, countTextLines(item.create));
            } else if (Array.isArray(item?.hunks) && item.hunks.length > 0) {
              for (const h of item.hunks) {
                const target = unwrapString(h?.target);
                const replacement = unwrapString(h?.replacement);
                const delta = countChangedLines(target, replacement);
                lines += delta;
                if (delta > 0) editSpans.push({ target, replacement });
              }
            } else {
              opaque = true;
              lines = 10;
            }
            if (lines > 0) {
              actions.push({ type: 'write', path: fullPath, lines, isCreate, opaque, editSpans });
            }
          }
        } else if (typeof innerArgs.edits === 'string' && innerArgs.edits.trim()) {
          let sawPath = false;
          for (const p of extractPathsFromTruncatedEdits(innerArgs.edits, cwd)) {
            sawPath = true;
            actions.push({ type: 'write', path: p, lines: 12, isCreate: false, opaque: true, editSpans: [] });
          }
          if (!sawPath) {
            actions.push({ type: 'truncated_batch_edit' });
          }
        }
      }
    }
    return actions;
  }

  if (lower === 'invoke_subagent') {
    if (isQualifyingReviewSubagentCall(args)) {
      const role = unwrapString(args.Role ?? args.role).trim() || unwrapString(args.TypeName ?? args.typeName).trim();
      actions.push({ type: 'review', label: role || 'review-subagent' });
    }
    return actions;
  }

  if (lower === 'send_message') {
    const recipient = unwrapString(args.Recipient ?? args.recipient).trim();
    const message = unwrapString(args.Message ?? args.message).trim();
    if (
      recipient &&
      knownReviewSubagentIds instanceof Set &&
      knownReviewSubagentIds.has(recipient) &&
      message.length >= 15 && hasReviewAssignment(message)
    ) {
      actions.push({ type: 'review', label: `re-review(${redactCredentialText(recipient).slice(0, 8)})` });
    }
    return actions;
  }

  if (lower === 'run_workflow') {
    // 独立代码盲审统一走 invoke_subagent(TypeName="research") 或 Swarm 独立审查员，不把 run_workflow 当作盲审完成凭证
    return actions;
  }

  return actions;
}

export { confirmedProposalPath } from '../../core/evolve-proposal-exemption.mjs';

/** 分析当前轮轨迹，判断是否达到日常代码审查门槛及最后改动后是否已完成有效独立盲审。 */
export function analyzeCurrentTurnDailyReview(entries, {
  proposalPath = '',
  workspaceRoots = [],
  minSubstantiveFiles = 3,
  minChangedLines = 60,
  minFileTriggerLines = DEFAULT_MIN_FILE_TRIGGER_LINES,
  knownReviewSubagentIds = new Set(),
  brainConvDir = '',
  onReviewBatch
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const lastUserStepIndex = lastUserIdx >= 0 && list[lastUserIdx]?.step_index != null && Number.isFinite(Number(list[lastUserIdx].step_index))
    ? Number(list[lastUserIdx].step_index)
    : -1;
  const lastUserTsMs = lastUserIdx >= 0 && Number.isFinite(Date.parse(list[lastUserIdx]?.created_at || ''))
    ? Date.parse(list[lastUserIdx].created_at)
    : 0;
  const turnEntries = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;

  let seq = 0;
  const writes = [];
  const isProposal = path => isProposalPathMatch(path, proposalPath, workspaceRoots);
  const reviews = [];
  const allFileRecords = [];
  let batch = pendingToolBatch([]);
  const brainRoot = brainConvDir ? dirname(brainConvDir) : '';
  const workflowSpawns = [];
  const delegateChildren = new Map();
  const childWritesCache = new Map();

  const recordWrittenFile = (rawPath, callBucket = null) => {
    const fileKey = normalizeFileKey(rawPath);
    const raw = normalizeRawFilePath(rawPath);
    if (!fileKey || !raw) return;
    if (
      isScratchOrTempPath(raw) ||
      /(?:^|\/)(?:\.tiangong\/(?:execution-board\.md|swarm-blueprint\.json|pause-checkpoint\.md)|\.claude\/plans\/)/i.test(raw.replace(/\\/g, '/'))
    ) {
      return;
    }
    const rec = { fileKey, raw, failed: false };
    allFileRecords.push(rec);
    if (callBucket) callBucket.push(rec);
  };

  const ingestDelegateChildWrites = (cid, { turnIndex, stepIndex, anchored, seqValue, maxAt = Infinity }) => {
    if (!brainRoot || !cid) return;
    const meta = delegateChildren.get(cid);
    if (!meta) return;
    if (!childWritesCache.has(cid)) {
      childWritesCache.set(cid, readChildWriteActions(brainRoot, cid));
    }
    const actions = childWritesCache.get(cid) || [];
    const minWriteAt = Number(meta.minWriteAt || 0);
    let localWriteIndex = meta.ingestedCount;
    while (meta.ingestedCount < actions.length) {
      const act = actions[meta.ingestedCount];
      if (Number.isFinite(maxAt) && act.at > 0 && act.at > maxAt) break;
      meta.ingestedCount += 1;
      if (minWriteAt > 0 && act.at > 0 && act.at < minWriteAt) continue;
      if (isProposal(act.path)) continue;
      recordWrittenFile(act.path);
      if (isSubstantiveCodePath(act.path)) {
        localWriteIndex += 1;
        const nextSeq = seqValue != null ? seqValue : ++seq;
        writes.push({
          turnIndex,
          seq: nextSeq,
          stepIndex,
          writeIndex: localWriteIndex,
          anchored,
          fileKey: normalizeFileKey(act.path),
          rawPath: normalizeRawFilePath(act.path),
          displayPath: toDisplayFileLabel(act.path),
          lines: act.lines,
          isCreate: Boolean(act.isCreate),
          opaque: Boolean(act.opaque),
          editSpans: Array.isArray(act.editSpans) ? act.editSpans : [],
          source: 'delegate'
        });
      }
    }
  };

  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    const stepIndex = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;
    // 相对尾部序号可供当前门禁判断次序，不足以跨调用认定同一批改动。
    const anchored = /^\d+$/.test(String(entry.step_index)) && Number.isSafeInteger(stepIndex);
    // 单步内的写入序号不随尾窗滑动；全局 seq 只用于本次分析中的审查先后判断。
    let writeIndex = 0;

    if (typeUpper === 'TRANSCRIPT_GAP') {
      batch.discardUnnumbered();
      continue;
    }

    if (typeUpper === 'GENERIC') {
      const pairedCall = batch.take(entry);
      const entryTsMs = Date.parse(entry.created_at || '');
      const pairedTimeOk = Boolean(pairedCall) && (!Number.isFinite(entryTsMs) || !Number.isFinite(pairedCall.tsMs) || entryTsMs >= pairedCall.tsMs);
      if (
        brainRoot &&
        pairedTimeOk &&
        pairedCall.delegateSpawn &&
        typeof entry.content === 'string'
      ) {
        const m = CREATED_SUBAGENT_ID_RE.exec(entry.content);
        if (m && m[1] && pairedCall.delegateSpawn.isDelegate && !delegateChildren.has(m[1])) {
          const spawn = pairedCall.delegateSpawn;
          delegateChildren.set(m[1], {
            spawnSeq: spawn.seq,
            spawnTurnIndex: spawn.turnIndex,
            spawnStepIndex: spawn.stepIndex,
            spawnAnchored: spawn.anchored,
            minWriteAt: 0,
            ingestedCount: 0
          });
        }
      }
      if (
        pairedTimeOk &&
        pairedCall.writeMeta &&
        isDefinitiveNoOpWriteFailure(entry, pairedCall.writeMeta)
      ) {
        for (const w of pairedCall.writeRecords) w.failed = true;
        for (const r of pairedCall.allFileRecords) r.failed = true;
        continue;
      }
      if (
        pairedTimeOk &&
        pairedCall.isTruncatedBatchEdit &&
        typeof entry.content === 'string' &&
        entry.content.includes('Applied edits to ')
      ) {
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          if (isProposal(p)) continue;
          recordWrittenFile(p);
          if (isSubstantiveCodePath(p)) {
            seq += 1;
            writes.push({
              turnIndex: i, seq,
              stepIndex,
              writeIndex: ++writeIndex,
              anchored,
              fileKey: normalizeFileKey(p),
              rawPath: normalizeRawFilePath(p),
              displayPath: toDisplayFileLabel(p),
              lines: 12,
              isCreate: false,
              opaque: true,
              editSpans: [],
              failed: false
            });
          }
        }
      }
      continue;
    }

    if (
      brainRoot &&
      typeUpper === 'SYSTEM_MESSAGE' &&
      typeof entry.content === 'string'
    ) {
      const m = PARENT_MESSAGE_SENDER_RE.exec(entry.content);
      if (m && m[1]) {
        const senderCid = m[1];
        if (!delegateChildren.has(senderCid) && isKnownDelegateSelfMetadata(brainConvDir, brainRoot, senderCid)) {
          delegateChildren.set(senderCid, {
            spawnSeq: ++seq,
            spawnTurnIndex: i,
            spawnStepIndex: stepIndex,
            spawnAnchored: anchored,
            minWriteAt: lastUserTsMs,
            ingestedCount: 0
          });
        }
        if (delegateChildren.has(senderCid)) {
          const msgAt = Date.parse(entry.created_at || '');
          ingestDelegateChildWrites(senderCid, {
            turnIndex: i,
            stepIndex,
            anchored,
            seqValue: null,
            maxAt: Number.isFinite(msgAt) ? msgAt : Infinity
          });
        }
      }
    }

    if (typeUpper !== 'PLANNER_RESPONSE') continue;
    if (!Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0) {
      batch = pendingToolBatch([]);
      continue;
    }
    const plannerTsMs = Date.parse(entry.created_at || '');
    const batchCalls = [];
    for (const tc of entry.tool_calls) {
      const callSlot = {
        callKey: toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId),
        tsMs: plannerTsMs,
        writeMeta: null,
        delegateSpawn: null,
        isTruncatedBatchEdit: false,
        writeRecords: [],
        allFileRecords: []
      };
      batchCalls.push(callSlot);
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const tcLower = String(tc.name).trim().toLowerCase();
      if (tcLower === 'run_workflow') {
        seq += 1;
        workflowSpawns.push({ seq, turnIndex: i, stepIndex, anchored });
      } else if (brainRoot && tcLower === 'invoke_subagent') {
        const tcArgs = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
        const subType = unwrapString(tcArgs.TypeName ?? tcArgs.typeName).trim().toLowerCase();
        const subPrompt = unwrapString(tcArgs.Prompt ?? tcArgs.prompt).trim();
        const isDelegate = subType === 'self' && !isReadonlyReviewPrompt(subPrompt);
        seq += 1;
        callSlot.delegateSpawn = { isDelegate, seq, turnIndex: i, stepIndex, anchored };
      } else if (brainRoot && tcLower === 'send_message') {
        const tcArgs = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
        const recip = unwrapString(tcArgs.Recipient ?? tcArgs.recipient).trim();
        if (recip && !delegateChildren.has(recip) && isKnownDelegateSelfMetadata(brainConvDir, brainRoot, recip)) {
          seq += 1;
          delegateChildren.set(recip, {
            spawnSeq: seq,
            spawnTurnIndex: i,
            spawnStepIndex: stepIndex,
            spawnAnchored: anchored,
            minWriteAt: lastUserTsMs,
            ingestedCount: 0
          });
        } else if (recip && delegateChildren.has(recip)) {
          seq += 1;
          const meta = delegateChildren.get(recip);
          meta.spawnSeq = seq;
          meta.spawnTurnIndex = i;
          meta.spawnStepIndex = stepIndex;
          meta.spawnAnchored = anchored;
        }
      }
      const rawArgs = tc.args ?? tc.arguments ?? tc.input;
      callSlot.writeMeta = extractWriteToolMeta(tc.name, rawArgs);
      const actions = extractDailyReviewActions(tc.name, rawArgs, knownReviewSubagentIds);
      for (const act of actions) {
        seq += 1;
        if (act.type === 'truncated_batch_edit') {
          callSlot.isTruncatedBatchEdit = true;
        } else if (act.type === 'write') {
          if (isProposal(act.path)) continue;
          recordWrittenFile(act.path, callSlot.allFileRecords);
          if (isSubstantiveCodePath(act.path)) {
            const wRec = {
              turnIndex: i, seq,
              stepIndex,
              writeIndex: ++writeIndex,
              anchored,
              fileKey: normalizeFileKey(act.path),
              rawPath: normalizeRawFilePath(act.path),
              displayPath: toDisplayFileLabel(act.path),
              lines: act.lines,
              isCreate: Boolean(act.isCreate),
              opaque: Boolean(act.opaque),
              editSpans: Array.isArray(act.editSpans) ? act.editSpans : [],
              failed: false
            };
            writes.push(wRec);
            callSlot.writeRecords.push(wRec);
          }
        } else if (act.type === 'review') {
          const args = parseToolArgsObject(rawArgs);
          reviews.push({ turnIndex: i, seq, stepIndex, label: act.label, at: Date.parse(entry.created_at),
            role: unwrapString(args.Role ?? args.role).trim(), type: unwrapString(args.TypeName ?? args.typeName).toLowerCase(),
            recipient: tc.name === 'send_message' ? unwrapString(args.Recipient ?? args.recipient) : '' });
        }
      }
    }
    batch = pendingToolBatch(batchCalls);
  }

  // 兜底补采尚未经 [Message] 回收或仅存在于 subagents / run_workflow 步骤中的本轮及跨轮唤醒可写子代理写入
  if (brainConvDir && brainRoot) {
    for (const extra of discoverSubagentDelegatesFromMetadata(brainConvDir, lastUserStepIndex >= 0 ? lastUserStepIndex : 0, lastUserTsMs)) {
      if (!delegateChildren.has(extra.cid)) {
        let resolvedSpawnSeq = null;
        let resolvedTurnIndex = turnEntries.length - 1;
        let resolvedAnchored = extra.spawnStep != null && Number.isSafeInteger(extra.spawnStep);
        if (extra.isWorkflow) {
          // 按真实 run_workflow 调用步序定位 spawnSeq，避免赋在独立盲审之后导致误判合法盲审失效
          let matchedWf = null;
          if (extra.spawnStep != null && workflowSpawns.length > 0) {
            for (let k = workflowSpawns.length - 1; k >= 0; k -= 1) {
              const ws = workflowSpawns[k];
              if (Number.isFinite(ws.stepIndex) && extra.spawnStep >= ws.stepIndex && extra.spawnStep <= ws.stepIndex + 10) {
                matchedWf = ws;
                break;
              }
            }
            if (!matchedWf) {
              for (let k = workflowSpawns.length - 1; k >= 0; k -= 1) {
                if (Number.isFinite(workflowSpawns[k].stepIndex) && workflowSpawns[k].stepIndex <= extra.spawnStep) {
                  matchedWf = workflowSpawns[k];
                  break;
                }
              }
            }
          } else if (workflowSpawns.length > 0) {
            matchedWf = workflowSpawns[workflowSpawns.length - 1];
          }
          if (matchedWf) {
            resolvedSpawnSeq = matchedWf.seq;
            resolvedTurnIndex = matchedWf.turnIndex;
            resolvedAnchored = matchedWf.anchored || resolvedAnchored;
          } else if (extra.spawnStep != null && reviews.length > 0) {
            const firstLaterRev = reviews.find((r) => Number.isFinite(r.stepIndex) && extra.spawnStep < r.stepIndex);
            if (firstLaterRev) {
              resolvedSpawnSeq = Math.max(0.1, firstLaterRev.seq - 0.5);
              resolvedTurnIndex = Math.max(0, firstLaterRev.turnIndex - 1);
            }
          }
        }
        delegateChildren.set(extra.cid, {
          spawnSeq: resolvedSpawnSeq != null ? resolvedSpawnSeq : ++seq,
          spawnTurnIndex: resolvedTurnIndex,
          spawnStepIndex: extra.spawnStep ?? (lastUserStepIndex >= 0 ? lastUserStepIndex : 0),
          spawnAnchored: resolvedAnchored,
          minWriteAt: extra.minWriteAt || 0,
          ingestedCount: 0
        });
      }
    }
    for (const [cid, meta] of delegateChildren.entries()) {
      const actions = childWritesCache.get(cid) ?? readChildWriteActions(brainRoot, cid);
      childWritesCache.set(cid, actions);
      if (meta.ingestedCount >= actions.length) continue;
      const latestRev = reviews.at(-1);
      const remaining = actions.slice(meta.ingestedCount);
      const hasPostReviewWrite = Boolean(
        latestRev && (
          meta.spawnSeq > latestRev.seq ||
          (!Number.isFinite(latestRev.at) && remaining.length > 0) ||
          (Number.isFinite(latestRev.at) && remaining.some((a) => a.at > 0 && a.at > latestRev.at)) ||
          remaining.some((a) => !a.at)
        )
      );
      const fallbackSeq = hasPostReviewWrite ? ++seq : meta.spawnSeq + 0.001;
      ingestDelegateChildWrites(cid, {
        turnIndex: meta.spawnTurnIndex,
        stepIndex: meta.spawnStepIndex,
        anchored: meta.spawnAnchored,
        seqValue: fallbackSeq,
        maxAt: Infinity
      });
    }
    if (writes.length > 1) {
      writes.sort((a, b) => a.seq - b.seq);
    }
  }

  // 剔除配对回执已确证 0 修改的失败/中止写调用，防止失败重试翻倍 totalDelta 或虚报未写入文件
  let validWriteLen = 0;
  for (const w of writes) {
    if (!w.failed) writes[validWriteLen++] = w;
  }
  writes.length = validWriteLen;

  const allWrittenFileMap = new Map();
  for (const rec of allFileRecords) {
    if (!rec.failed && !allWrittenFileMap.has(rec.fileKey)) {
      allWrittenFileMap.set(rec.fileKey, rec.raw);
    }
  }
  const allWrittenFiles = [...allWrittenFileMap.values()];

  if (writes.length === 0) {
    return {
      hasSubstantiveWrite: false,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'no_substantive_write',
      substantiveFileCount: 0,
      codeFileCount: 0,
      substantiveFiles: [],
      frontendFiles: [],
      allWrittenFiles,
      changedLines: 0,
      writeAnchor: '',
      lastUserTsMs,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: reviews.length
    };
  }

  const fileDisplayMap = new Map();
  const fileRawMap = new Map();
  const writesByFileKey = new Map();
  let totalChangedLines = 0;
  for (const w of writes) {
    totalChangedLines += w.lines;
    if (!fileDisplayMap.has(w.fileKey)) {
      fileDisplayMap.set(w.fileKey, w.displayPath);
      fileRawMap.set(w.fileKey, w.rawPath);
      writesByFileKey.set(w.fileKey, []);
    }
    writesByFileKey.get(w.fileKey).push(w);
  }
  const codeFileKeys = new Set();
  for (const [fk, rawPath] of fileRawMap) {
    if (!isLowRiskMetadataJsonPath(rawPath, writesByFileKey.get(fk))) {
      codeFileKeys.add(fk);
    }
  }

  const substantiveFileCount = fileDisplayMap.size;
  const codeFileCount = codeFileKeys.size;
  const substantiveFiles = [...fileDisplayMap.values()].slice(0, 12);
  const frontendFiles = [...fileRawMap.values()].filter((p) => isFrontendUiPath(p));
  const firstWriteSeq = writes[0].seq;
  const lastWrite = writes[writes.length - 1];
  const writeAnchor = `${lastWrite.stepIndex}_${lastWrite.writeIndex}`;

  // 文件数门槛配套最低行数底线（默认 15 行），避免纯发版 1 行/文件版本号同步或纯清单 JSON 误触发重型多专家盲审
  const effectiveMinFileLines = Math.max(1, Math.min(Number(minFileTriggerLines) || DEFAULT_MIN_FILE_TRIGGER_LINES, minChangedLines));
  const meetsThreshold = (codeFileCount >= minSubstantiveFiles && totalChangedLines >= effectiveMinFileLines) ||
    totalChangedLines >= minChangedLines;
  if (!meetsThreshold) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'below_threshold',
      substantiveFileCount,
      codeFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      lastUserTsMs,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: reviews.length
    };
  }

  // 仅承认发生在首次实质代码写入之后的独立审查（写入前的探索或历史审查不顶替）
  const postStartReviews = reviews.filter((r) => r.seq > firstWriteSeq);
  if (postStartReviews.length === 0) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: true,
      reasonCode: 'no_review_after_write',
      anchored: lastWrite.anchored,
      substantiveFileCount,
      codeFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      lastUserTsMs,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: 0
    };
  }

  const latestReview = postStartReviews[postStartReviews.length - 1];
  onReviewBatch?.({ entries: turnEntries, requests: postStartReviews, writes });
  if (latestReview.seq > lastWrite.seq) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: false,
      reasonCode: 'reviewed',
      anchored: lastWrite.anchored,
      lastWriteTurnIndex: lastWrite.turnIndex,
      substantiveFileCount,
      codeFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      lastUserTsMs,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: postStartReviews.length
    };
  }

  // 审查后又有修改：判定属于「针对已审文件的定向小修」还是「触及新实质文件/大改需要补审」
  const reviewedKeys = new Set();
  for (const w of writes) {
    if (w.seq < latestReview.seq) reviewedKeys.add(w.fileKey);
  }
  const postReviewNewFileMap = new Map();
  const postReviewModifiedFileMap = new Map();
  let postReviewChangedLines = 0;
  for (const w of writes) {
    if (w.seq > latestReview.seq) {
      postReviewChangedLines += w.lines;
      if (!postReviewModifiedFileMap.has(w.fileKey)) {
        postReviewModifiedFileMap.set(w.fileKey, w.displayPath);
      }
      if (!reviewedKeys.has(w.fileKey) && !postReviewNewFileMap.has(w.fileKey)) {
        postReviewNewFileMap.set(w.fileKey, w.displayPath);
      }
    }
  }

  const postReviewNewFiles = [...postReviewNewFileMap.values()];
  const postReviewModifiedFiles = [...postReviewModifiedFileMap.values()];
  if (postReviewNewFiles.length === 0 && postReviewChangedLines < minChangedLines) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: false,
      reasonCode: 'targeted_fix_after_review',
      anchored: lastWrite.anchored,
      lastWriteTurnIndex: lastWrite.turnIndex,
      substantiveFileCount,
      codeFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      lastUserTsMs,
      postReviewNewFiles: [],
      postReviewModifiedFiles,
      postReviewChangedLines,
      reviewCount: postStartReviews.length
    };
  }

  return {
    hasSubstantiveWrite: true,
    meetsThreshold: true,
    needsReview: true,
    reasonCode: 'modified_after_review',
    anchored: lastWrite.anchored,
    substantiveFileCount,
    codeFileCount,
    substantiveFiles,
    frontendFiles,
    allWrittenFiles,
    changedLines: totalChangedLines,
    writeAnchor,
    lastUserTsMs,
    postReviewNewFiles,
    postReviewModifiedFiles,
    postReviewChangedLines,
    reviewCount: postStartReviews.length
  };
}

// 双出口只交给有效且归属一致的工程计划。显式入口、历史成员、仅调研均不构成接管。
function isSwarmManagedSession(payload, ctx) {
  const bp = resolveBoundActiveBlueprint(payload.conversationId, payload, ctx);
  if (bp?.kind !== 'engineering' || bp.paused || !['ready', 'executing'].includes(bp.status)) return false;
  if (!getActiveBlueprintPhases(bp).some((p) => ['pending', 'in_progress'].includes(p.status))) return false;
  if ((bp.orchestration || bp.approvalHash) && bp.approvalHash !== computeBlueprintHash(bp)) return false;
  return validateBlueprint(bp).ok;
}

function isLowQuotaProtected(conversationId, ctx) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return false;
  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  if (quota?.byok?.active) return false;
  return isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true });
}

function resolveAuditTargetsFromPayload(frontendFiles, payload) {
  if (!Array.isArray(frontendFiles) || frontendFiles.length === 0) return [];

  const rawRoots = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) rawRoots.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) {
    rawRoots.push(payload.workspaceRoot.trim());
  }
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    rawRoots.push(payload.cwd.trim());
  }

  const candidateRoots = [];
  const seenRoots = new Set();
  for (const r of rawRoots) {
    try {
      const absRoot = resolve(r);
      const key = absRoot.replace(/\\/g, '/').toLowerCase();
      if (seenRoots.has(key)) continue;
      seenRoots.add(key);
      candidateRoots.push(absRoot);
    } catch {
      // 忽略无效工作区路径
    }
  }

  const targets = [];
  const seenAbs = new Set();
  for (const rawPath of frontendFiles) {
    const cleanPath = String(rawPath || '').trim();
    if (!cleanPath || !isFrontendUiPath(cleanPath)) continue;

    const isAbs = /^[A-Za-z]:[\\/]|^\//.test(cleanPath) || isAbsolute(cleanPath);
    if (isAbs) {
      try {
        const absPath = resolve(cleanPath);
        const key = absPath.replace(/\\/g, '/').toLowerCase();
        if (seenAbs.has(key)) continue;
        seenAbs.add(key);

        let displayPath = '';
        for (const root of candidateRoots) {
          const rel = relative(root, absPath).replace(/\\/g, '/');
          if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
            displayPath = rel;
            break;
          }
        }
        if (!displayPath) {
          displayPath = toDisplayFileLabel(cleanPath);
        }
        targets.push({ scanPath: absPath, displayPath, root: candidateRoots[0] || '' });
      } catch {
        // Fail-Open
      }
      continue;
    }

    if (candidateRoots.length === 0) continue;
    for (const root of candidateRoots) {
      try {
        const absPath = resolve(root, cleanPath);
        if (!existsSync(absPath)) continue;
        const key = absPath.replace(/\\/g, '/').toLowerCase();
        if (seenAbs.has(key)) break;
        seenAbs.add(key);
        targets.push({
          scanPath: cleanPath,
          displayPath: cleanPath.replace(/\\/g, '/'),
          root
        });
        break;
      } catch {
        // Fail-Open
      }
    }
  }

  return targets;
}

function formatGapItems(gaps, fallbackFiles = [], maxShow = 25) {
  const items = Array.isArray(gaps) && gaps.length > 0
    ? gaps.map((g) => formatUncoveredGapLabel(g.path, g.ranges))
    : (Array.isArray(fallbackFiles) ? fallbackFiles : []);
  if (!items.length) return '';
  if (items.length <= maxShow) return items.join('、');
  return `${items.slice(0, maxShow).join('、')} 等共 ${items.length} 个文件`;
}

function buildDailyReviewGateReason({
  exitKind,
  analysis,
  minSubstantiveFiles,
  minChangedLines,
  minFileTriggerLines = DEFAULT_MIN_FILE_TRIGGER_LINES,
  attemptNumber,
  maxIntercepts,
  reviewSkillPath,
  checklistPaths,
  testTiersPaths = [],
  verificationCliHint = '',
  frontendFiles = [],
  uiCraftSkillPath = '',
  uiAuditText = '',
  hygieneAuditText = '',
  redToGreenHint = ''
}) {
  const isCommit = exitKind === 'commit';
  const header = isCommit
    ? '【天工日常代码审查门禁·提交前拦截】拦截直接 git commit'
    : '【天工日常代码审查门禁·收尾兜底】拦截未经独立盲审直接收尾';

  if (analysis.reasonCode === 'unverified_delegation') {
    const gapText = formatGapItems(analysis.missingGaps, analysis.missingFiles);
    const gaps = gapText ? `仅补查以下文件/改动行段：${gapText}。` : '未能核实覆盖范围，请先核对本轮业务变更。';
    const diag = analysis.verificationDiagnostics || {};
    let lead = '仅有委托不能证明完成。先核对在途成员、实际读取和回报，禁止重复派工。';
    if (diag.runningCount > 0 && !diag.validReviewCount) {
      lead = `审查员仍在途运行中（${diag.runningCount} 名在途）。先核对在途成员状态并等待回报，禁止重复派工。`;
    } else if (diag.mutatingCount > 0 && !diag.validReviewCount) {
      lead = '仅有委托不能证明完成（审查员触发了非只读/写入工具，本轮只读证据作废）。先核对在途成员、实际读取和回报，禁止重复派工。';
    } else if (diag.validReviewCount > 0) {
      lead = '独立审查已回报但覆盖不完整。先核对实际读取与漏覆行段，禁止重复派工。';
    }
    const baseText = header + '：' + lead + gaps +
      '优先请原审查员对上述漏审行段用 read_file（超 46KB 按 ByteOffset 续读）或 fast_batch_search(type="git", pattern="diff -- <path>")（已提交干净工作树可用 show HEAD -- <path>）补证并向主会话回报；审查员严禁调用 run_command 执行 node/脚本/单测（否则整轮只读证据作废，复现命令交主会话执行）；确需终端完整 git diff 时，可单派首行带 [readonly] 的 self 只读审查员；无法确认时列出未验证项，不要宣称通过。';
    if (attemptNumber >= 2) {
      return `${baseText}\n【第 ${attemptNumber}/${maxIntercepts} 次警告】同一批改动补证仍未闭环即再次尝试${isCommit ? '提交' : '收尾'}，请按上述精确缺口补齐后再继续（或由用户加 #skip-review 明确跳过）。`;
    }
    return baseText;
  }
  const fileList = analysis.substantiveFiles.join('、') || '实质源码';
  const deltaSummary = analysis.reasonCode === 'modified_after_review'
    ? (analysis.postReviewNewFiles.length > 0
        ? `上次审查后又新增修改了未审文件（${analysis.postReviewNewFiles.join('、')}，审后约 ${analysis.postReviewChangedLines} 行）`
        : `上次审查后又大幅改动了约 ${analysis.postReviewChangedLines} 行（>= 阈值 ${minChangedLines} 行）`)
    : `本轮已改动 ${analysis.substantiveFileCount} 个实质文件（约 ${analysis.changedLines} 行，触发阈值 >= ${minSubstantiveFiles} 文件且 >= ${minFileTriggerLines} 行，或 >= ${minChangedLines} 行），尚无实质改动后的独立审查记录`;

  const lines = [
    `${header}：${deltaSummary}。`,
    `- 本轮实质改动文件：${fileList}`,
    `- 审查规范（按需 read_file，不以自审或探索子代理替代独立盲审）：${reviewSkillPath}`
  ];

  if (analysis.reasonCode === 'modified_after_review') {
    const postMod = Array.isArray(analysis.postReviewModifiedFiles) ? analysis.postReviewModifiedFiles : [];
    const postModText = formatGapItems(analysis.postModifiedGaps, postMod);
    if (postModText) {
      lines.push(`- 审后变动待复核文件与行段（共 ${postMod.length || analysis.postModifiedGaps?.length || 0} 个）：${postModText}`);
    }
    const priorMissedText = formatGapItems(analysis.priorMissedGaps, []);
    if (priorMissedText) {
      lines.push(`- 首轮审查漏覆行段（请一并补查）：${priorMissedText}`);
    }
  }

  if (checklistPaths.length > 0) {
    lines.push(`- 项目自检清单（传给审查专家逐条核对）：${checklistPaths.join('、')}`);
  } else {
    lines.push('- 项目自检清单：当前未发现 .tiangong/review-checklist.md 或 docs/review-checklist.md（如审出新类型架构暗病，修完建议沉淀）。');
  }

  if (testTiersPaths.length > 0) {
    lines.push(`- 项目测试契约（核对变更测试是否遵守分层与复用底座）：${testTiersPaths.join('、')}`);
  }
  if (verificationCliHint) {
    lines.push(`- 关联选测参考（主会话按需执行，审查员禁跑命令）：${verificationCliHint}`);
  }

  if (uiCraftSkillPath && frontendFiles.length > 0) {
    const uiLabels = frontendFiles.slice(0, 6).map((p) => toDisplayFileLabel(p)).join('、');
    lines.push(
      `- 前端交互工艺规范（涉前端改动 ${uiLabels}，请审查员按需 read_file 核查交互状态完整度与模板味）：${uiCraftSkillPath}`
    );
    if (uiAuditText) {
      lines.push(`- 前端静态扫描线索（请审查员对照核实 file:line，确认属实一并纳入修复清单）：\n${uiAuditText}`);
    }
  }

  if (hygieneAuditText) {
    lines.push(`- 仓库卫生静态线索（请审查员对照核实 file:line，确认属实一并纳入修复清单）：\n${hygieneAuditText}`);
  }

  if (redToGreenHint) {
    lines.push(`- ${redToGreenHint}`);
  }

  if (analysis.reasonCode === 'modified_after_review') {
    lines.push(
      '- 审后复核指引：优先通过 send_message 唤醒原审查员，仅针对上述审后改动文件（及如有首轮漏覆行段）用 read_file 或 fast_batch_search(type="git", pattern="diff -- <path>") 定向复核补证并回报，无需重审未动大文件；审查员严禁调用 run_command 执行 node/脚本/单测（否则整轮只读证据作废，复现命令交主会话执行）；确需终端完整 git diff 时，可单派首行带 [readonly] 的 self 只读审查员。'
    );
  } else {
    lines.push(
      '- 按变动类型派出 1–3 名正交对抗只读审查子代理（invoke_subagent, TypeName: "research", Model: "flash"，Role 含 Reviewer/Auditor/审查，Prompt 给每人对应的变更路径、符号、公共契约和自检清单路径；合计覆盖全部变更，不重复整仓摸底，跨界风险交叉取证），审查员严禁调用 run_command 执行 node/脚本/单测（仅用 read_file/fast_batch_search/白名单只读 git 取证，复现命令交主会话执行），重点交叉核查：状态机/并发/静默失败、与未改既有文件的耦合与宿主边界、规格符合度与测试反证。'
    );
  }
  lines.push(
    '- 收到报告后由主会话逐条 read_file 核实并修复确认问题，重跑构建/单测后即可正常提交或收尾（单次跳过请在用户消息中附带 #skip-review）。'
  );

  if (attemptNumber >= 2) {
    lines.push(
      `【第 ${attemptNumber}/${maxIntercepts} 次警告】同一批改动尚未补充独立审查子代理即再次尝试${isCommit ? '提交' : '收尾'}，建议完成盲审后再继续（或由用户加 #skip-review 明确跳过）。`
    );
  }

  return lines.join('\n');
}

/**
 * 校验本轮最后一次实质写入之后，转录中是否确有一条 `git commit` 命令以退出码 0 实际执行成功（防 PreToolUse 提前落盘却在下游被拒或 commit 失败时绕过 Stop）
 */
function hasCompletedGitCommitAfterWrite(turnEntries, lastWriteTurnIndex) {
  if (!Array.isArray(turnEntries) || !Number.isInteger(lastWriteTurnIndex)) return false;
  let batch = null;
  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    const typeUpper = String(entry?.type || '').toUpperCase();
    if (typeUpper === 'TRANSCRIPT_GAP') {
      batch?.discardUnnumbered();
      continue;
    }
    if (typeUpper === 'PLANNER_RESPONSE') {
      const plannerTsMs = Date.parse(entry.created_at || '');
      batch = Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0
        ? pendingToolBatch(entry.tool_calls.map((tc) => {
            const lower = String(tc?.name || '').trim().toLowerCase();
            const args = parseToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
            const cmd = lower === 'run_command' ? unwrapString(args.CommandLine ?? args.command ?? args.cmd) : '';
            return {
              callKey: toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId),
              turnIndex: i,
              tsMs: plannerTsMs,
              isGitCommit: Boolean(cmd && isGitCommitCommand(cmd))
            };
          }))
        : null;
      continue;
    }
    if (typeUpper === 'GENERIC' && batch) {
      const call = batch.take(entry);
      if (!call || !call.isGitCommit || call.turnIndex <= lastWriteTurnIndex) continue;
      const entryTsMs = Date.parse(entry.created_at || '');
      if (Number.isFinite(entryTsMs) && Number.isFinite(call.tsMs) && entryTsMs < call.tsMs) continue;
      const header = resultHeader(entry.content);
      if (classifyToolResult(entry, { command: true }) === 'completed' && commandExitCode(header.body) === 0) {
        return true;
      }
    }
  }
  return false;
}

function evaluateDailyReviewCore(exitKind, payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  const dr = qg?.dailyReview;
  if (!settings?.enabled || !qg?.enabled || !dr || dr.enabled === false) return null;
  if (exitKind === 'commit' && dr.commitGateEnabled === false) return null;
  if (exitKind === 'stop' && dr.stopGateEnabled === false) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  const skippedByTag = hasEscapeHatch(lastUserInput, '#skip-review');

  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  if (isSwarmManagedSession(payload, ctx)) return null;

  // 低配额保护区放行，避免与低配额禁新派子代理互相死锁
  if (isLowQuotaProtected(conversationId, ctx)) return null;

  const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
  if (!transcriptPath) return null;

  const rawEntries = readTranscriptTailEntries(transcriptPath);
  if (rawEntries.length === 0) return null;

  const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);
  const knownReviewSubagentIds = loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir);
  const brainConvDir = resolveBrainConversationDirForReview(transcriptPath, conversationId, appDataDir);

  const minSubstantiveFiles = clampInt(dr.minSubstantiveFiles, 1, 50, 3);
  const minChangedLines = clampInt(dr.minChangedLines, 10, 5000, 60);
  const minFileTriggerLines = clampInt(dr.minFileTriggerLines, 1, minChangedLines, DEFAULT_MIN_FILE_TRIGGER_LINES);
  const maxIntercepts = clampInt(dr.maxInterceptsPerBatch, 1, 5, 2);

  let batch;
  const projectId = hierarchy?.self?.projectId;
  const workspaceRoots = [
    payload.cwd,
    payload.workspaceRoot,
    ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])
  ];
  let stopProposalPath = '';
  if (exitKind === 'stop') {
    stopProposalPath = confirmedProposalPath(conversationId, projectId, { dataDir, now });
    if (!stopProposalPath && hasBlockedFinalReply(entries)) {
      stopProposalPath = blockedEvolveProposalPath(conversationId, projectId, { dataDir, now });
    }
  }
  const analysis = analyzeCurrentTurnDailyReview(entries, {
    onReviewBatch: value => { batch = value; },
    proposalPath: stopProposalPath,
    workspaceRoots,
    minSubstantiveFiles,
    minChangedLines,
    minFileTriggerLines,
    knownReviewSubagentIds,
    brainConvDir
  });

  const wsNormForReceipt = normalizeRawFilePath(resolveWorkspaceHintFromPayload(payload)).toLowerCase();
  const filesDigestForReceipt = createHash('sha256')
    .update(JSON.stringify([wsNormForReceipt, analysis.substantiveFiles, analysis.changedLines]))
    .digest('hex')
    .slice(0, 24);
  const commitPassedKey = analysis.anchored && analysis.writeAnchor
    ? `${conversationId}::dailyReviewCommitPassed::${analysis.writeAnchor}::${filesDigestForReceipt}`
    : '';
  const commitReceipt = exitKind === 'stop' && commitPassedKey &&
    (analysis.reasonCode === 'reviewed' || analysis.reasonCode === 'targeted_fix_after_review')
    ? getStateKey(commitPassedKey, { dataDir, now })
    : null;
  const hasCommitPassReceipt = Boolean(
    commitReceipt &&
    batch &&
    hasCompletedGitCommitAfterWrite(batch.entries, analysis.lastWriteTurnIndex)
  );

  if (!skippedByTag && batch && !hasCommitPassReceipt) {
    const latest = batch.requests.at(-1);
    const wsRoot = resolveWorkspaceHintFromPayload(payload);
    if (analysis.reasonCode === 'modified_after_review') {
      // 保留 modified_after_review 主因语义，附带精确审后变动行段与审前未动文件首轮漏审行段
      const postWrites = batch.writes.filter(w => w.seq > latest.seq);
      if (postWrites.length > 0) {
        const postGapInfo = inspectDailyReviewFileGaps({
          writes: postWrites,
          workspaceRoot: wsRoot,
          turnStartedAt: analysis.lastUserTsMs
        });
        if (postGapInfo?.gaps?.length) {
          analysis.postModifiedGaps = postGapInfo.gaps;
        }
      }
      const postKeys = new Set(postWrites.map(w => w.fileKey));
      const untouchedPriorWrites = batch.writes.filter(w => w.seq < latest.seq && !postKeys.has(w.fileKey));
      if (untouchedPriorWrites.length > 0) {
        const priorCheck = unverifiedReviewFiles({
          ...batch,
          writes: untouchedPriorWrites,
          conversationId,
          appDataDir,
          workspaceRoot: wsRoot,
          turnStartedAt: analysis.lastUserTsMs,
          detailed: true
        });
        if (priorCheck?.gaps?.length) {
          analysis.priorMissedGaps = priorCheck.gaps;
        }
      }
    } else {
      // 仅保留既有的末轮定向小修豁免。出现新的审查委托后，逐文件核验改动覆盖。
      const isTargetedFix = analysis.reasonCode === 'targeted_fix_after_review';
      const writes = isTargetedFix
        ? batch.writes.filter(w => w.seq < latest.seq) : batch.writes;
      const exemptPostWrites = isTargetedFix
        ? batch.writes.filter(w => w.seq > latest.seq) : [];
      const verified = unverifiedReviewFiles({
        ...batch,
        writes,
        exemptPostWrites,
        conversationId,
        appDataDir,
        workspaceRoot: wsRoot,
        turnStartedAt: analysis.lastUserTsMs,
        detailed: true
      });
      if (!verified || verified.missingFiles.length) {
        analysis.needsReview = true;
        analysis.reasonCode = 'unverified_delegation';
        analysis.missingFiles = verified ? verified.missingFiles : null;
        analysis.missingGaps = verified ? verified.gaps : [];
        analysis.verificationDiagnostics = verified ? verified.diagnostics : null;
      }
    }
  }

  const recordOutcomeOnce = (outcome) => {
    const anchor = analysis.writeAnchor || 'none';
    const statKey = `${conversationId}::dailyReviewStat::${outcome}::${anchor}`;
    // 先确认累计落盘再写去重键。状态文件写失败时，累计文件内有限的幂等键兜底。
    updateStateKey(statKey, (existing) => {
      if (existing || !recordDailyReviewOutcome(outcome, { dataDir, now, onceKey: statKey })) return null;
      return { outcome, exitKind };
    }, { dataDir, now });
  };

  if (skippedByTag) {
    if (analysis.needsReview) {
      recordOutcomeOnce('skippedByTag');
    }
    return null;
  }

  if (!analysis.needsReview) {
    if (analysis.reasonCode === 'reviewed') {
      recordOutcomeOnce('passedReviewed');
      if (exitKind === 'commit' && commitPassedKey) {
        markStateKey(commitPassedKey, { writeAnchor: analysis.writeAnchor, reasonCode: 'reviewed' }, { dataDir, now });
      }
    } else if (analysis.reasonCode === 'targeted_fix_after_review') {
      recordOutcomeOnce('passedTargetedFix');
      if (exitKind === 'commit' && commitPassedKey) {
        markStateKey(commitPassedKey, { writeAnchor: analysis.writeAnchor, reasonCode: 'targeted_fix_after_review' }, { dataDir, now });
      }
    }
    return null;
  }

  const stateKey = `${conversationId}::dailyReviewIntercept::${analysis.writeAnchor}`;
  // 仅稳定的宿主调用号可证明重送。同一批次的另一次真实调用（即使同毫秒）另记一次。
  const call = payload?.toolCall;
  const request = payload?.hookEventId ?? (exitKind === 'commit'
    ? call?.id ?? call?.toolCallId ?? call?.tool_call_id ?? payload?.toolCallId : null);
  const identified = (typeof request === 'string' && request.trim().length > 0) || Number.isSafeInteger(request);
  const attemptId = identified
    ? createHash('sha256').update(JSON.stringify([exitKind, request])).digest('hex').slice(0, 32) : randomUUID();
  let capped = false;
  let nextCount = 0;
  let replay = null;
  const stored = updateStateKey(stateKey, (prev) => {
    const attempts = Array.isArray(prev?.attempts) ? prev.attempts : [];
    replay = attempts.find(a => a.id === attemptId);
    if (replay) {
      nextCount = replay.count;
      return null;
    }
    const prevCount = Number(prev?.count || 0);
    if (prevCount >= maxIntercepts) {
      capped = true;
      return null;
    }
    nextCount = prevCount + 1;
    if (identified) attempts.push({ id: attemptId, count: nextCount, ts: now });
    return {
      count: nextCount,
      attempts,
      lastExit: exitKind,
      writeAnchor: analysis.writeAnchor,
      files: analysis.substantiveFiles,
      changedLines: analysis.changedLines
    };
  }, { dataDir, now });
  if (capped) {
    recordOutcomeOnce('failOpenCapped');
    return null;
  }
  if (nextCount === 0) {
    // 极端锁写失败 Fail-Open：仍按第 1 次尝试生成提示，不产生非法 0/N 文案
    nextCount = 1;
  }

  const reviewSkillPath = resolveReviewSkillPath();
  const checklistPaths = resolveProjectChecklistPaths(payload);
  const testTiersPaths = resolveProjectTestTiersPaths(payload);
  const wsHintForVerify = resolveTargetWorkspaceForReview(payload, analysis);
  const verificationCliPath = resolveVerificationCliPath();
  const verificationCliHint = verificationCliPath && wsHintForVerify
    ? `node "${verificationCliPath}" test-plan --workspace "${wsHintForVerify.replace(/\\/g, '/')}" --compact`
    : '';
  const uc = qg?.uiCraft;
  const frontendFiles = Array.isArray(analysis.frontendFiles) ? analysis.frontendFiles : [];
  const shouldAttachUiCraft = Boolean(
    frontendFiles.length > 0 &&
    uc?.enabled !== false &&
    uc?.staticAuditEnabled !== false &&
    !hasEscapeHatch(lastUserInput, '#skip-ui-craft')
  );
  let uiCraftSkillPath = '';
  let uiAuditText = '';
  if (shouldAttachUiCraft) {
    uiCraftSkillPath = resolveUiCraftSkillPath();
    try {
      const auditTargets = resolveAuditTargetsFromPayload(frontendFiles, payload);
      if (auditTargets.length > 0) {
        const mergedFindings = [];
        for (const target of auditTargets) {
          const report = auditFrontendFiles([target.scanPath], { cwd: target.root || undefined });
          if (Array.isArray(report?.findings) && report.findings.length > 0) {
            for (const f of report.findings) {
              mergedFindings.push({
                ...f,
                file: target.displayPath || toDisplayFileLabel(f.file)
              });
            }
          }
        }
        const formatted = formatUiAuditFindings({ findings: mergedFindings }, { maxItems: 6 });
        if (typeof formatted === 'string' && formatted.trim()) {
          uiAuditText = formatted.trim();
        }
      }
    } catch {
      // Fail-Open：静态扫描异常绝不阻断日常代码审查流程
    }
  }

  const hygieneFiles = Array.isArray(analysis.allWrittenFiles) && analysis.allWrittenFiles.length > 0
    ? analysis.allWrittenFiles
    : (Array.isArray(analysis.substantiveFiles) ? analysis.substantiveFiles : []);
  let hygieneAuditText = '';
  if (hygieneFiles.length > 0) {
    try {
      const summary = collectReviewHygieneSummary(hygieneFiles, payload, ctx);
      if (typeof summary === 'string' && summary.trim()) {
        hygieneAuditText = summary.trim();
      }
    } catch {
      // Fail-Open：仓库卫生静态扫描异常绝不阻断日常代码审查流程
    }
  }

  let redToGreenHint = '';
  if (wsHintForVerify && dataDir) {
    try {
      const convR2g = detectRedToGreenEvidence(wsHintForVerify, dataDir, {
        now,
        untilAt: now,
        conversationId
      });
      let r2g = convR2g;
      // 仅当当前会话自身无任何观测时，允许在短窗（15 分钟）内有限回退至外部 CLI 匿名记录（conversationId === ''），
      // 严禁跨非空 conversationId 借用其他会话的 Red->Green 或失败记录。
      const hasConvSignal = Boolean(convR2g?.detected || convR2g?.narrowScreen || Number(convR2g?.failedAt || 0) > 0);
      if (!hasConvSignal) {
        r2g = detectRedToGreenEvidence(wsHintForVerify, dataDir, {
          now,
          untilAt: now,
          maxAgeMs: 15 * 60 * 1000,
          anonymousOnly: true,
          allowPassConversationId: conversationId
        });
      }
      if (r2g?.detected) {
        const failLabel = r2g.failedCount !== null && r2g.failedCount !== undefined
          ? `原失败 ${r2g.failedCount} 项`
          : '原失败观测';
        redToGreenHint = `测试验证线索：已捕获 Red->Green 收敛证据（${failLabel} -> 洁净通过）`;
      } else if (r2g?.narrowScreen) {
        redToGreenHint = '测试验证线索：近期测试通过命令覆盖范围窄于原失败命令（narrowScreen），请审查员核对测试覆盖完整度';
      } else if (Number(r2g?.failedAt || 0) > 0) {
        const failLabel = r2g.failedCount !== null && r2g.failedCount !== undefined
          ? `失败 ${r2g.failedCount} 项`
          : '存在未转绿失败';
        redToGreenHint = `测试验证线索：近期测试存在未转绿失败观测（${failLabel}），请审查员核对测试覆盖完整度`;
      }
    } catch {
      // Fail-Open：Red->Green 观测探测异常绝不阻断日常代码审查流程
    }
  }

  const reason = buildDailyReviewGateReason({
    exitKind,
    analysis,
    minSubstantiveFiles,
    minChangedLines,
    minFileTriggerLines,
    attemptNumber: nextCount,
    maxIntercepts,
    reviewSkillPath,
    checklistPaths,
    testTiersPaths,
    verificationCliHint,
    frontendFiles,
    uiCraftSkillPath,
    uiAuditText,
    hygieneAuditText,
    redToGreenHint
  });

  const isCommit = exitKind === 'commit';
  try {
    const { keys } = loadState({ dataDir, key: conversationId, now });
    recordDailyReviewIntercept(isCommit ? 'interceptedCommit' : 'interceptedStop', {
      dataDir, now: replay?.ts ?? now, conversationId, attemptId, retry: !stored,
      batchKey: [normalizeRawFilePath(resolveWorkspaceHintFromPayload(payload)), analysis.writeAnchor],
      anchored: analysis.anchored,
      version: typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : readInstalledVersion(resolvePluginRootDir(), ''),
      evolution: keys[`${conversationId}::evolveSubmitted`]?.conversationId === conversationId,
      target: `${analysis.substantiveFileCount} 文件 / 约 ${analysis.changedLines} 行`,
      reason: isCommit
        ? `非 Swarm 中大型实质改动未经独立审查即尝试 git commit（第 ${nextCount}/${maxIntercepts} 次拦截）`
        : `非 Swarm 中大型实质改动未经独立审查即尝试收尾（第 ${nextCount}/${maxIntercepts} 次兜底）`
    });
  } catch {
    // 观测不可用不改变门禁决策。
  }

  return {
    decision: isCommit ? 'deny' : 'continue',
    reason: redactCredentialText(reason)
  };
}

/**
 * 出口 A：PreToolUse -> run_command(git commit) 日常代码审查拦截门禁
 */
export function evaluateDailyReviewCommitGate(payload, args, ctx, { getHierarchy } = {}) {
  const commandText = unwrapString(args?.CommandLine ?? args?.command ?? args?.cmd);
  if (!isGitCommitCommand(commandText)) return null;
  return evaluateDailyReviewCore('commit', payload, ctx, { getHierarchy });
}

/**
 * 出口 B：Stop 日常代码审查兜底门禁（覆盖改完不 commit 直接收尾）
 */
export function evaluateDailyReviewStopGate(payload, ctx, { getHierarchy } = {}) {
  return evaluateDailyReviewCore('stop', payload, ctx, { getHierarchy });
}

function extractUserRequestBody(rawContent) {
  const s = String(rawContent || '').trim();
  if (!s) return '';
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(s);
  return (m ? m[1] : s).trim();
}

function collectTurnReviewSubagentIds(turnEntries) {
  const ids = new Set();
  let callBatch = null;
  for (const e of turnEntries || []) {
    const t = String(e?.type || '').toUpperCase();
    if (t === 'TRANSCRIPT_GAP') {
      callBatch?.discardUnnumbered();
      continue;
    }
    if (t === 'PLANNER_RESPONSE') {
      callBatch = Array.isArray(e.tool_calls) && e.tool_calls.length > 0
        ? pendingToolBatch(e.tool_calls.map((tc) => {
            const lower = String(tc?.name || '').trim().toLowerCase();
            const args = parseToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
            return {
              callKey: toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId),
              isReviewSpawn: lower === 'invoke_subagent' && isQualifyingReviewSubagentCall(args)
            };
          }))
        : null;
      continue;
    }
    if (t === 'GENERIC' && callBatch && typeof e.content === 'string') {
      const call = callBatch.take(e);
      if (call?.isReviewSpawn) {
        const m = CREATED_SUBAGENT_ID_RE.exec(e.content);
        if (m && m[1]) ids.add(m[1]);
      }
    }
  }
  return ids;
}

function hasTailBuildOrTestCompletion(turnEntries, brainConvDir) {
  const memberDir = brainConvDir ? join(brainConvDir, '.system_generated') : '';
  const bgTasks = new Map();
  let hydLastPlannerIdx = -1;
  for (let i = turnEntries.length - 1; i >= 0; i -= 1) {
    if (String(turnEntries[i]?.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
      hydLastPlannerIdx = i;
      break;
    }
  }

  const buildCallSpec = (tc, stepIndex, atMs) => {
    const lower = String(tc?.name || '').trim().toLowerCase();
    const args = parseToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
    const callKey = toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId);
    if (lower === 'run_command') {
      return { callKey, kind: 'run_command', command: unwrapString(args.CommandLine ?? args.command ?? args.cmd), stepIndex, atMs };
    }
    if (/^(?:mcp_agy-fast_fast_run_checks|fast_run_checks|mcp__agy-fast__fast_run_checks)$/.test(lower)) {
      return { callKey, kind: 'fast_run_checks', args, stepIndex, atMs };
    }
    if (lower === 'call_mcp_tool' && /^(?:fast_)?run_checks$/i.test(unwrapString(args.ToolName ?? args.toolName))) {
      return { callKey, kind: 'fast_run_checks', args: parseToolArgsObject(args.Arguments ?? args.arguments), stepIndex, atMs };
    }
    return { callKey, kind: 'other', stepIndex, atMs };
  };

  let callBatch = null;
  for (let i = 0; i < turnEntries.length; i += 1) {
    const e = turnEntries[i];
    const t = String(e?.type || '').toUpperCase();
    if (t === 'TRANSCRIPT_GAP') {
      callBatch?.discardUnnumbered();
      continue;
    }
    if (t === 'PLANNER_RESPONSE') {
      const explicitStep = parseExplicitStepIndex(e.step_index);
      const stepIndex = explicitStep !== null ? explicitStep : i;
      const atMs = Date.parse(e.created_at || '') || 0;
      callBatch = Array.isArray(e.tool_calls) && e.tool_calls.length > 0
        ? pendingToolBatch(e.tool_calls.map((tc) => buildCallSpec(tc, stepIndex, atMs)))
        : null;
      continue;
    }
    if (t === 'GENERIC' && callBatch) {
      const call = callBatch.take(e);
      if (!call) continue;
      const entryTsMs = Date.parse(e.created_at || '');
      if (Number.isFinite(entryTsMs) && call.atMs > 0 && entryTsMs < call.atMs) continue;
      const header = resultHeader(e.content);
      if (call.kind === 'run_command') {
        const cls = classifyToolResult(e, { command: true });
        if (cls === 'started' && call.command) {
          const tid = String(e.task_id ?? e.taskId ?? extractBackgroundTaskId(header.body)).trim();
          if (tid) {
            const explicitStep = parseExplicitStepIndex(e.step_index);
            const taskStepMatch = /\/task-(\d+)$/.exec(tid);
            const taskStep = explicitStep !== null
              ? explicitStep
              : (taskStepMatch ? Number(taskStepMatch[1]) : call.stepIndex);
            bgTasks.set(tid, { command: call.command, step: taskStep, at: call.atMs });
          }
        } else if (i > hydLastPlannerIdx && cls === 'completed' && commandExitCode(header.body) === 0) {
          const cmdKind = classifyShellCommand(call.command);
          if (cmdKind === 'build_or_unit' || cmdKind === 'live') {
            return true;
          }
        }
      } else if (i > hydLastPlannerIdx && call.kind === 'fast_run_checks') {
        const checkReceipts = parseBatchCheckReceipts({ args: call.args, header, entry: e, at: call.atMs, completedAt: Date.parse(header.completed || e.created_at || '') || call.atMs });
        if (
          checkReceipts.length > 0 &&
          checkReceipts.every((r) => r.passed) &&
          checkReceipts.some((r) => {
            const k = classifyShellCommand(r.command);
            return k === 'build_or_unit' || k === 'live';
          })
        ) {
          return true;
        }
      }
    } else if (i > hydLastPlannerIdx && t === 'SYSTEM_MESSAGE' && bgTasks.size > 0 && memberDir) {
      const done = hostTaskResult(e, memberDir, bgTasks);
      if (done && done.exit_code === 0) {
        const info = bgTasks.get(done.task_id);
        const cmdKind = info?.command ? classifyShellCommand(info.command) : 'ignored';
        if (cmdKind === 'build_or_unit' || cmdKind === 'live') {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 出口 C：PreInvocation 事件驱动前置审前预检（把缺口发现左移到模型动笔写结项汇报之前）
 * - 支持工具循环内（invocationNum > 0）及异步 [Message] / 后台任务唤醒首轮（invocationNum === 0）；
 * - 仅在紧邻上一批刚收到「独立审查员回报」或「构测通过回执」时激活，新用户输入与常规改码步零干预；
 * - 绝不消耗 Stop 门禁的 maxInterceptsPerBatch 配额，仅作单次精准前置提醒。
 */
export function evaluateDailyReviewPreInvocation(payload, ctx, { getHierarchy } = {}) {
  try {
    const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
    const qg = settings?.modules?.quotaGuard;
    const dr = qg?.dailyReview;
    if (!settings?.enabled || !qg?.enabled || !dr || dr.enabled === false || dr.stopGateEnabled === false) return null;

    const conversationId = String(payload?.conversationId || '').trim();
    if (!conversationId) return null;

    const lastUserInput = String(payload?.lastUserInput || '');
    if (hasEscapeHatch(lastUserInput, '#skip-review')) return null;

    const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
    if (hierarchy?.self?.isChild) return null;
    if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;
    if (isSwarmManagedSession(payload, ctx)) return null;
    if (isLowQuotaProtected(conversationId, ctx)) return null;

    const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
    if (!transcriptPath) return null;

    const rawEntries = readTranscriptTailEntries(transcriptPath);
    if (rawEntries.length === 0) return null;

    let lastUserIdx = -1;
    for (let i = rawEntries.length - 1; i >= 0; i -= 1) {
      if (String(rawEntries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
        lastUserIdx = i;
        break;
      }
    }
    // 若宿主在 invocationNum === 0 携带了全新用户输入但尚未写入 transcript，直接放行避免错把上一轮尾巴当成当前唤醒
    if (Number(payload?.invocationNum ?? 0) === 0 && lastUserIdx >= 0) {
      const normCur = lastUserInput.replace(/\s+/g, ' ').trim();
      const normRec = extractUserRequestBody(rawEntries[lastUserIdx]?.content).replace(/\s+/g, ' ').trim();
      if (normCur && normRec) {
        const sameTurnInput = normCur === normRec ||
          (normCur.length >= 64 && normRec.startsWith(normCur)) ||
          (normRec.length >= 64 && normCur.startsWith(normRec));
        if (!sameTurnInput) return null;
      }
    }

    const rawTurn = lastUserIdx >= 0 ? rawEntries.slice(lastUserIdx + 1) : rawEntries;
    let lastPlannerIdx = -1;
    for (let i = rawTurn.length - 1; i >= 0; i -= 1) {
      if (String(rawTurn[i]?.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
        lastPlannerIdx = i;
        break;
      }
    }
    if (lastPlannerIdx < 0 || lastPlannerIdx >= rawTurn.length - 1) return null;

    const knownReviewSubagentIds = loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir);
    for (const spawnedReviewId of collectTurnReviewSubagentIds(rawTurn)) {
      knownReviewSubagentIds.add(spawnedReviewId);
    }
    const lastPlannerRaw = rawTurn[lastPlannerIdx];
    const lastPlannerHasExecTool = Array.isArray(lastPlannerRaw?.tool_calls) && lastPlannerRaw.tool_calls.some((tc) => {
      const lower = String(tc?.name || '').trim().toLowerCase();
      if (lower === 'run_command' || /^(?:mcp_agy-fast_fast_run_checks|fast_run_checks|mcp__agy-fast__fast_run_checks)$/.test(lower)) return true;
      if (lower === 'call_mcp_tool') {
        const a = parseToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
        return /^(?:fast_)?run_checks$/i.test(unwrapString(a.ToolName ?? a.toolName));
      }
      return false;
    });
    const tailEntries = rawTurn.slice(lastPlannerIdx + 1);

    let justReceivedReviewReply = false;
    let mayHaveBuildOrTestCompletion = false;
    for (const e of tailEntries) {
      const t = String(e?.type || '').toUpperCase();
      if (t === 'SYSTEM_MESSAGE' && typeof e.content === 'string') {
        const m = PARENT_MESSAGE_SENDER_RE.exec(e.content);
        if (m && m[1] && knownReviewSubagentIds.has(m[1])) {
          justReceivedReviewReply = true;
        } else if (e.content.includes('finished with result:') || /\/task-\d+\b/.test(e.content)) {
          mayHaveBuildOrTestCompletion = true;
        }
      } else if (t === 'GENERIC' && lastPlannerHasExecTool && typeof e.content === 'string') {
        mayHaveBuildOrTestCompletion = true;
      }
    }
    if (!justReceivedReviewReply && !mayHaveBuildOrTestCompletion) return null;

    const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);
    const brainConvDir = resolveBrainConversationDirForReview(transcriptPath, conversationId, appDataDir);
    const minSubstantiveFiles = clampInt(dr.minSubstantiveFiles, 1, 50, 3);
    const minChangedLines = clampInt(dr.minChangedLines, 10, 5000, 60);
    const minFileTriggerLines = clampInt(dr.minFileTriggerLines, 1, minChangedLines, DEFAULT_MIN_FILE_TRIGGER_LINES);
    const workspaceRoots = [
      payload.cwd,
      payload.workspaceRoot,
      ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])
    ];

    let batch = null;
    const analysis = analyzeCurrentTurnDailyReview(entries, {
      onReviewBatch: (value) => { batch = value; },
      workspaceRoots,
      minSubstantiveFiles,
      minChangedLines,
      minFileTriggerLines,
      knownReviewSubagentIds,
      brainConvDir
    });
    if (!analysis.meetsThreshold || !batch) return null;

    const wsRoot = resolveWorkspaceHintFromPayload(payload);

    // 收集本轮已知审查员最新向主会话发来 [Message] 的步序与时刻：
    // 仅在某笔请求的对应审查员于该请求之后已发出最新回报时，才豁免其刚回报后 0.5–1s 尚未切回 IDLE 的短暂竞态（绝不用 R1 旧回报误豁免在途 R2）。
    const reportedReviewLatestBySender = new Map();
    for (let idx = 0; idx < batch.entries.length; idx += 1) {
      const e = batch.entries[idx];
      if (String(e?.type || '').toUpperCase() === 'SYSTEM_MESSAGE' && typeof e.content === 'string') {
        const m = PARENT_MESSAGE_SENDER_RE.exec(e.content);
        if (m && m[1] && knownReviewSubagentIds.has(m[1])) {
          const tsMatch = /\[Message\][\s\S]*?\btimestamp=(\S+)/.exec(e.content);
          const msgTs = tsMatch ? Date.parse(tsMatch[1]) : NaN;
          const entryTs = Date.parse(e.created_at || '');
          const atMs = Number.isFinite(entryTs) && Number.isFinite(msgTs)
            ? Math.max(entryTs, msgTs)
            : (Number.isFinite(entryTs) ? entryTs : (Number.isFinite(msgTs) ? msgTs : NaN));
          reportedReviewLatestBySender.set(m[1], { turnIndex: idx, atMs });
        }
      }
    }

    // 场景 A：刚回收审查员回报（或审完后后台/同步构测刚通过）且本轮已满足审查顺序 -> 在写结项汇报前提前校验覆盖账
    if (analysis.reasonCode === 'reviewed' || analysis.reasonCode === 'targeted_fix_after_review') {
      const shouldCheckCoverage = justReceivedReviewReply ||
        (mayHaveBuildOrTestCompletion && hasTailBuildOrTestCompletion(batch.entries, brainConvDir));
      if (!shouldCheckCoverage) return null;

      const latest = batch.requests.at(-1);
      const isTargetedFix = analysis.reasonCode === 'targeted_fix_after_review';
      const writes = isTargetedFix ? batch.writes.filter(w => w.seq < latest.seq) : batch.writes;
      const exemptPostWrites = isTargetedFix ? batch.writes.filter(w => w.seq > latest.seq) : [];
      const verified = unverifiedReviewFiles({
        ...batch,
        writes,
        exemptPostWrites,
        conversationId,
        appDataDir,
        workspaceRoot: wsRoot,
        turnStartedAt: analysis.lastUserTsMs,
        allowReportedRunningIds: reportedReviewLatestBySender,
        detailed: true
      });
      if (!verified || verified.diagnostics?.runningCount > 0 || verified.missingFiles.length === 0) {
        return null;
      }
      const gapText = formatGapItems(verified.gaps, verified.missingFiles);
      if (!gapText) return null;
      const gapHash = createHash('sha256').update(gapText).digest('hex').slice(0, 16);
      const dedupeKey = `${conversationId}::preReviewGap::${analysis.writeAnchor}::${gapHash}`;
      if (hasStateKey(dedupeKey, { dataDir, now })) return null;
      markStateKey(dedupeKey, { writeAnchor: analysis.writeAnchor, gaps: verified.missingFiles }, { dataDir, now });
      return {
        injectSteps: [{
          systemMessage: {
            systemMessage: `【天工审前预检】刚回收的独立审查回报尚有未覆盖改动行段：${gapText}。请在写结项汇报前，先通过 send_message 请原审查员定向 read_file 补读上述行段并回报（避免收尾时被 Stop 门禁打回重写）。`
          }
        }]
      };
    }

    // 场景 B：审后又大改且刚跑完构测成功 -> 在写总结前提前给出精确复审行号清单（严格经 pendingToolBatch 与 parseBatchCheckReceipts 配对）
    if (mayHaveBuildOrTestCompletion && analysis.reasonCode === 'modified_after_review') {
      if (!hasTailBuildOrTestCompletion(batch.entries, brainConvDir)) return null;

      const dedupeKey = `${conversationId}::prePostReviewRemind::${analysis.writeAnchor}`;
      if (hasStateKey(dedupeKey, { dataDir, now })) return null;

      const latest = batch.requests.at(-1);
      const postWrites = batch.writes.filter(w => w.seq > latest.seq);
      const postGapInfo = inspectDailyReviewFileGaps({
        writes: postWrites,
        workspaceRoot: wsRoot,
        turnStartedAt: analysis.lastUserTsMs
      });
      const postText = formatGapItems(postGapInfo?.gaps, analysis.postReviewModifiedFiles);

      const postKeys = new Set(postWrites.map(w => w.fileKey));
      const untouchedPriorWrites = batch.writes.filter(w => w.seq < latest.seq && !postKeys.has(w.fileKey));
      let priorText = '';
      if (untouchedPriorWrites.length > 0) {
        const priorCheck = unverifiedReviewFiles({
          ...batch,
          writes: untouchedPriorWrites,
          conversationId,
          appDataDir,
          workspaceRoot: wsRoot,
          turnStartedAt: analysis.lastUserTsMs,
          allowReportedRunningIds: reportedReviewLatestBySender,
          detailed: true
        });
        if (priorCheck?.gaps?.length) {
          priorText = `；另请一并补查首轮漏覆：${formatGapItems(priorCheck.gaps, [])}`;
        }
      }

      markStateKey(dedupeKey, { writeAnchor: analysis.writeAnchor }, { dataDir, now });
      return {
        injectSteps: [{
          systemMessage: {
            systemMessage: `【天工审前预检】上次审查后又改动了约 ${analysis.postReviewChangedLines} 行（${analysis.postReviewModifiedFiles.length} 个文件），尚未完成定向复审。建议在写结项汇报前，先通过 send_message 唤醒原审查员仅复核以下精确行段：${postText}${priorText}。`
          }
        }]
      };
    }

    return null;
  } catch {
    return null;
  }
}
