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
import { unverifiedReviewFiles } from '../../core/blueprint-evidence.mjs';
import { formatUncoveredGapLabel } from '../../core/daily-review-evidence.mjs';
import { recordDailyReviewIntercept, recordDailyReviewOutcome } from '../../core/daily-review-stats.mjs';
import { readInstalledVersion } from '../../core/updater.mjs';
import { REPO_REL, resolveReviewChecklistPath } from '../../core/repo-tiangong.mjs';
import { resolveTestTiersPath } from '../../core/test-tiers.mjs';
import { getStateKey, loadState, updateStateKey } from '../../core/state.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../../core/ui-static-audit.mjs';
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
const REVIEW_ROLE_RE = /(?:review(?:er)?|audit(?:or)?|bugbot|security[-_\s]?review|code[-_\s]?review|diff[-_\s]?review|审查|盲审|复核|暗病|隐患|体检|核验|自审)/i;
const REVIEW_STRONG_PROMPT_RE = /(?:code[-_\s]?review|diff[-_\s]?review|blind[-_\s]?review|adversarial[-_\s]?review|review[-_\s]?checklist|security[-_\s]?audit|\b(?:re-?review|review|audit)\b.{0,36}\b(?:code|changes?|patch|diff|implementation|fixes)\b|审查(?:本次|代码|改动|变更|隐患|暗病)|独立(?:审查|盲审)|盲审|复审|复核(?:改动|变更|代码)|排查(?:隐患|暗病))/i;

function hasReviewAssignment(text) {
  if (/(?:无需|不是|不必|不要|不做|不需要)\s*(?:代码|独立)?(?:审查|复核|复审|盲审)/.test(text)) return false;
  return REVIEW_STRONG_PROMPT_RE.test(text) ||
    (/(?:审查|复核|核查|审计|检查|review|audit)/i.test(text) && /(?:改动|变更|代码|差异|回归|缺陷|漏洞|git\s+diff)/i.test(text));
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

function readChildWriteActions(brainRoot, cid) {
  if (!brainRoot || !cid || !/^[\w-]+$/.test(cid)) return [];
  const childTranscript = join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(childTranscript)) return [];
  try {
    const raw = readTranscriptTailEntries(childTranscript);
    if (!raw.length) return [];
    const hydrated = hydrateTruncatedTurnEntries(raw, childTranscript);
    const out = [];
    let pendingTruncated = 0;
    for (const entry of hydrated) {
      if (!entry || typeof entry !== 'object') continue;
      const typeUpper = String(entry.type || '').toUpperCase();
      const at = Date.parse(entry.created_at || '');
      if (
        pendingTruncated > 0 &&
        typeUpper === 'GENERIC' &&
        typeof entry.content === 'string' &&
        entry.content.includes('Applied edits to ')
      ) {
        pendingTruncated -= 1;
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          out.push({ path: p, lines: 12, isCreate: false, opaque: true, editSpans: [], at: Number.isFinite(at) ? at : 0 });
        }
        continue;
      }
      if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== 'object' || !tc.name) continue;
        const acts = extractDailyReviewActions(tc.name, tc.args ?? tc.arguments ?? tc.input, new Set());
        for (const act of acts) {
          if (act.type === 'truncated_batch_edit') {
            pendingTruncated += 1;
          } else if (act.type === 'write') {
            out.push({ ...act, at: Number.isFinite(at) ? at : 0 });
          }
        }
      }
    }
    return out;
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
        for (const item of unwrapArray(innerArgs.edits)) {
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
  const allWrittenFileMap = new Map();
  let pendingTruncatedBatchEdits = 0;
  const brainRoot = brainConvDir ? dirname(brainConvDir) : '';
  const pendingDelegateSpawns = [];
  const workflowSpawns = [];
  const delegateChildren = new Map();
  const childWritesCache = new Map();

  const recordWrittenFile = (rawPath) => {
    const fileKey = normalizeFileKey(rawPath);
    const raw = normalizeRawFilePath(rawPath);
    if (!fileKey || !raw) return;
    if (
      isScratchOrTempPath(raw) ||
      /(?:^|\/)(?:\.tiangong\/(?:execution-board\.md|relay-state\.json|swarm-blueprint\.json|pause-checkpoint\.md)|\.claude\/plans\/)/i.test(raw.replace(/\\/g, '/'))
    ) {
      return;
    }
    if (!allWrittenFileMap.has(fileKey)) {
      allWrittenFileMap.set(fileKey, raw);
    }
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

    if (
      brainRoot &&
      typeUpper === 'GENERIC' &&
      typeof entry.content === 'string' &&
      pendingDelegateSpawns.length > 0
    ) {
      const m = CREATED_SUBAGENT_ID_RE.exec(entry.content);
      if (m && m[1]) {
        const spawn = pendingDelegateSpawns.shift();
        if (spawn?.isDelegate && !delegateChildren.has(m[1])) {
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

    if (
      pendingTruncatedBatchEdits > 0 &&
      typeUpper === 'GENERIC' &&
      typeof entry.content === 'string' &&
      entry.content.includes('Applied edits to ')
    ) {
      pendingTruncatedBatchEdits -= 1;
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
            editSpans: []
          });
        }
      }
      continue;
    }

    if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    // 新一轮模型规划开始，清空上一轮未产生 Created 回执的失败派工占位，避免错配后续子代理
    pendingDelegateSpawns.length = 0;
    for (const tc of entry.tool_calls) {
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
        pendingDelegateSpawns.push({ isDelegate, seq, turnIndex: i, stepIndex, anchored });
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
      const actions = extractDailyReviewActions(tc.name, tc.args ?? tc.arguments ?? tc.input, knownReviewSubagentIds);
      for (const act of actions) {
        seq += 1;
        if (act.type === 'truncated_batch_edit') {
          pendingTruncatedBatchEdits += 1;
        } else if (act.type === 'write') {
          if (isProposal(act.path)) continue;
          recordWrittenFile(act.path);
          if (isSubstantiveCodePath(act.path)) {
            writes.push({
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
              editSpans: Array.isArray(act.editSpans) ? act.editSpans : []
            });
          }
        } else if (act.type === 'review') {
          const args = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
          reviews.push({ turnIndex: i, seq, stepIndex, label: act.label, at: Date.parse(entry.created_at),
            role: unwrapString(args.Role ?? args.role).trim(), type: unwrapString(args.TypeName ?? args.typeName).toLowerCase(),
            recipient: tc.name === 'send_message' ? unwrapString(args.Recipient ?? args.recipient) : '' });
        }
      }
    }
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

  const allWrittenFiles = [...allWrittenFileMap.values()];

  if (writes.length === 0) {
    return {
      hasSubstantiveWrite: false,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'no_substantive_write',
      substantiveFileCount: 0,
      substantiveFiles: [],
      frontendFiles: [],
      allWrittenFiles,
      changedLines: 0,
      writeAnchor: '',
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: reviews.length
    };
  }

  const fileDisplayMap = new Map();
  const fileRawMap = new Map();
  let totalChangedLines = 0;
  for (const w of writes) {
    totalChangedLines += w.lines;
    if (!fileDisplayMap.has(w.fileKey)) {
      fileDisplayMap.set(w.fileKey, w.displayPath);
      fileRawMap.set(w.fileKey, w.rawPath);
    }
  }

  const substantiveFileCount = fileDisplayMap.size;
  const substantiveFiles = [...fileDisplayMap.values()].slice(0, 12);
  const frontendFiles = [...fileRawMap.values()].filter((p) => isFrontendUiPath(p));
  const firstWriteSeq = writes[0].seq;
  const lastWrite = writes[writes.length - 1];
  const writeAnchor = `${lastWrite.stepIndex}_${lastWrite.writeIndex}`;

  const meetsThreshold = substantiveFileCount >= minSubstantiveFiles || totalChangedLines >= minChangedLines;
  if (!meetsThreshold) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'below_threshold',
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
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
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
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
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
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
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      allWrittenFiles,
      changedLines: totalChangedLines,
      writeAnchor,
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
    substantiveFiles,
    frontendFiles,
    allWrittenFiles,
    changedLines: totalChangedLines,
    writeAnchor,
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

function formatGapItems(gaps, fallbackFiles = [], maxShow = 12) {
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
  attemptNumber,
  maxIntercepts,
  reviewSkillPath,
  checklistPaths,
  testTiersPaths = [],
  verificationCliHint = '',
  frontendFiles = [],
  uiCraftSkillPath = '',
  uiAuditText = '',
  hygieneAuditText = ''
}) {
  const isCommit = exitKind === 'commit';
  const header = isCommit
    ? '【天工日常代码审查门禁·提交前拦截】拦截直接 git commit'
    : '【天工日常代码审查门禁·收尾兜底】拦截未经独立盲审直接收尾';

  if (analysis.reasonCode === 'unverified_delegation') {
    const gapText = formatGapItems(analysis.missingGaps, analysis.missingFiles);
    const gaps = gapText ? `仅补查以下文件/改动行段：${gapText}。` : '未能核实覆盖范围，请先核对本轮业务变更。';
    return header + '：仅有委托不能证明完成。先核对在途成员、实际读取和回报，禁止重复派工。' + gaps +
      '优先请原审查员对上述漏审行段用 read_file（超 46KB 按 ByteOffset 续读）或 fast_batch_search(type="git", pattern="diff -- <path>") 补证并向主会话回报；审查员严禁调用 run_command 执行 node/脚本/单测（否则整轮只读证据作废，复现命令交主会话执行）；确需终端完整 git diff 时，可单派首行带 [readonly] 的 self 只读审查员；无法确认时列出未验证项，不要宣称通过。';
  }
  const fileList = analysis.substantiveFiles.join('、') || '实质源码';
  const deltaSummary = analysis.reasonCode === 'modified_after_review'
    ? (analysis.postReviewNewFiles.length > 0
        ? `上次审查后又新增修改了未审文件（${analysis.postReviewNewFiles.join('、')}，审后约 ${analysis.postReviewChangedLines} 行）`
        : `上次审查后又大幅改动了约 ${analysis.postReviewChangedLines} 行（>= 阈值 ${minChangedLines} 行）`)
    : `本轮已改动 ${analysis.substantiveFileCount} 个实质文件（约 ${analysis.changedLines} 行，触发阈值 >= ${minSubstantiveFiles} 文件或 >= ${minChangedLines} 行），尚无实质改动后的独立审查记录`;

  const lines = [
    `${header}：${deltaSummary}。`,
    `- 本轮实质改动文件：${fileList}`,
    `- 审查规范（按需 read_file，不以自审或探索子代理替代独立盲审）：${reviewSkillPath}`
  ];

  if (analysis.reasonCode === 'modified_after_review') {
    const postMod = Array.isArray(analysis.postReviewModifiedFiles) ? analysis.postReviewModifiedFiles : [];
    if (postMod.length > 0) {
      lines.push(`- 审后变动待复核文件（共 ${postMod.length} 个）：${postMod.slice(0, 12).join('、')}${postMod.length > 12 ? ` 等` : ''}`);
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
    knownReviewSubagentIds,
    brainConvDir
  });

  if (!skippedByTag && batch) {
    const latest = batch.requests.at(-1);
    const wsRoot = resolveWorkspaceHintFromPayload(payload);
    if (analysis.reasonCode === 'modified_after_review') {
      // 保留 modified_after_review 主因语义，仅补充检查“审前已改且审后未动文件”是否仍有首轮漏审行段
      const postKeys = new Set(batch.writes.filter(w => w.seq > latest.seq).map(w => w.fileKey));
      const untouchedPriorWrites = batch.writes.filter(w => w.seq < latest.seq && !postKeys.has(w.fileKey));
      if (untouchedPriorWrites.length > 0) {
        const priorCheck = unverifiedReviewFiles({
          ...batch,
          writes: untouchedPriorWrites,
          conversationId,
          appDataDir,
          workspaceRoot: wsRoot,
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
        detailed: true
      });
      if (!verified || verified.missingFiles.length) {
        analysis.needsReview = true;
        analysis.reasonCode = 'unverified_delegation';
        analysis.missingFiles = verified ? verified.missingFiles : null;
        analysis.missingGaps = verified ? verified.gaps : [];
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
    } else if (analysis.reasonCode === 'targeted_fix_after_review') {
      recordOutcomeOnce('passedTargetedFix');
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

  const reason = buildDailyReviewGateReason({
    exitKind,
    analysis,
    minSubstantiveFiles,
    minChangedLines,
    attemptNumber: nextCount,
    maxIntercepts,
    reviewSkillPath,
    checklistPaths,
    testTiersPaths,
    verificationCliHint,
    frontendFiles,
    uiCraftSkillPath,
    uiAuditText,
    hygieneAuditText
  });

  const isCommit = exitKind === 'commit';
  try {
    const { keys } = loadState({ dataDir, key: conversationId, now });
    const binding = keys[`${conversationId}::relayBinding`];
    recordDailyReviewIntercept(isCommit ? 'interceptedCommit' : 'interceptedStop', {
      dataDir, now: replay?.ts ?? now, conversationId, attemptId, retry: !stored,
      batchKey: [normalizeRawFilePath(resolveWorkspaceHintFromPayload(payload)), analysis.writeAnchor],
      anchored: analysis.anchored,
      version: typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : readInstalledVersion(resolvePluginRootDir(), ''),
      relay: binding?.statePath && !binding.cleared,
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
