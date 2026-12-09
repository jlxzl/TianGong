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
 * 4. 精准避让：/swarm 活跃会话（自动让位于 Swarm 审改体系）、非顶层子会话、定时自动化、低配额保护区（防与禁新派死锁）、以及 #skip-review 逃生口均自动放行。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getAntigravityRoot, isAutomationHookPayload, readQuotaSamples } from '../../core/antigravity-db.mjs';
import {
  getBlueprintBinding,
  readBlueprint,
  resolveBlueprintPath,
  resolveWorkspaceHintFromPayload
} from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../../core/ui-static-audit.mjs';
import { hasEscapeHatch, isConversationInWindDown, isFrontendUiPath } from './helpers.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  extractFirstProgram,
  extractPathsFromTruncatedEdits,
  hydrateTruncatedTurnEntries,
  isSubstantiveCodePath,
  parseToolArgsObject,
  readTranscriptTailEntries,
  resolveTranscriptPath,
  splitPipelineStages,
  splitShellSegments,
  tokenizeShellArgs,
  unwrapArray,
  unwrapBool,
  unwrapString
} from './live-verification-guard.mjs';
import { hasSwarmSlashCommand, resolveUiCraftSkillPath } from './on-demand-inject.mjs';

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

const GIT_VALUE_FLAGS = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'
]);

const GIT_COMMIT_VALUE_FLAGS = new Set([
  '-m', '--message', '-f', '--file', '-c', '--reedit-message', '-t', '--template',
  '--reuse-message', '--author', '--date', '--cleanup', '--fixup', '--squash',
  '--pathspec-from-file', '--trailer'
]);

const NON_COMMIT_FLAGS = new Set(['--help', '-h', '--dry-run', '--short', '--porcelain']);

const EXCLUDED_REVIEW_SUBAGENT_TYPES = new Set(['browser', 'image-generator', 'image_generator']);
const REVIEW_ROLE_RE = /(?:review(?:er)?|audit(?:or)?|bugbot|security[-_\s]?review|code[-_\s]?review|diff[-_\s]?review|审查|盲审|复核|暗病|隐患|体检|核验|自审)/i;
const REVIEW_STRONG_PROMPT_RE = /(?:code[-_\s]?review|diff[-_\s]?review|blind[-_\s]?review|adversarial[-_\s]?review|review[-_\s]?checklist|security[-_\s]?audit|git\s+diff|审查(?:本次|代码|改动|变更|隐患|暗病)|独立(?:审查|盲审)|盲审|复核(?:改动|变更|代码)|排查(?:隐患|暗病))/i;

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

/**
 * 探测工作区中已存在的项目级审查自检清单（支持 docs/review-checklist.md 与 .claude/review-checklist.md）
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
    for (const rel of ['docs/review-checklist.md', '.claude/review-checklist.md']) {
      const candidate = join(absDir, rel);
      const norm = candidate.replace(/\\/g, '/');
      if (!seen.has(norm) && existsSync(candidate)) {
        seen.add(norm);
        found.push(norm);
      }
    }
  }
  return found;
}

function extractWrappedShellInnerCommand(program, rest) {
  const tokens = tokenizeShellArgs(rest);
  if (tokens.length === 0) return '';
  if (program === 'pwsh' || program === 'powershell') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '-command' || lower === '-c') {
        return tokens.slice(i + 1).join(' ').trim();
      }
      if (lower.startsWith('-command:') || lower.startsWith('-c:')) {
        const first = tokens[i].slice(tokens[i].indexOf(':') + 1);
        return [first, ...tokens.slice(i + 1)].join(' ').trim();
      }
    }
    return '';
  }
  if (program === 'cmd') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '/c' || lower === '/k') {
        return tokens.slice(i + 1).join(' ').trim();
      }
    }
    return '';
  }
  if (program === 'bash' || program === 'sh' || program === 'zsh') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '-c' || lower === '-lc' || lower === '-cl') {
        return tokens[i + 1] ? String(tokens[i + 1]).trim() : '';
      }
    }
    return '';
  }
  return '';
}

/**
 * 极速判定命令文本是否包含真实执行的 `git commit`（支持剥离 pwsh/cmd/bash 外壳包装，排除引号内字面量、-m 参数内伪装、--dry-run/--help 与其他 git 子命令）
 */
export function isGitCommitCommand(commandText, depth = 0) {
  const raw = String(commandText || '');
  if (!raw || depth > 3 || !/\bgit\b/i.test(raw) || !/\bcommit\b/i.test(raw)) {
    return false;
  }

  const segments = splitShellSegments(raw);
  for (const seg of segments) {
    const stages = splitPipelineStages(seg);
    for (const stage of stages) {
      const { program, rest } = extractFirstProgram(stage);
      if (!program || !rest) continue;

      if (
        program === 'pwsh' ||
        program === 'powershell' ||
        program === 'cmd' ||
        program === 'bash' ||
        program === 'sh' ||
        program === 'zsh'
      ) {
        const inner = extractWrappedShellInnerCommand(program, rest);
        if (inner && isGitCommitCommand(inner, depth + 1)) {
          return true;
        }
        continue;
      }

      if (program !== 'git') continue;
      const tokens = tokenizeShellArgs(rest);
      let subCmd = '';
      let subIdx = -1;
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i];
        if (!t) continue;
        if (GIT_VALUE_FLAGS.has(t)) {
          i += 1;
          continue;
        }
        if (t.startsWith('-')) continue;
        subCmd = t.toLowerCase();
        subIdx = i;
        break;
      }
      if (subCmd !== 'commit') continue;

      let isNonExecuting = false;
      for (let j = subIdx + 1; j < tokens.length; j += 1) {
        const rawArg = tokens[j];
        if (rawArg === '--') break;
        const arg = rawArg.toLowerCase();
        if (GIT_COMMIT_VALUE_FLAGS.has(arg)) {
          j += 1;
          continue;
        }
        if (NON_COMMIT_FLAGS.has(arg)) {
          isNonExecuting = true;
          break;
        }
      }
      if (!isNonExecuting) return true;
    }
  }
  return false;
}

function countTextLines(text) {
  const s = String(text || '');
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

function countChangedLines(target, replacement) {
  const a = countTextLines(target);
  const b = countTextLines(replacement);
  if (a === 0 && b === 0) return 1;
  return Math.max(a, b);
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
  return String(rawPath || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').toLowerCase();
}

function normalizeRawFilePath(rawPath) {
  return String(rawPath || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
}

function toDisplayFileLabel(rawPath) {
  const norm = String(rawPath || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/') || basename(norm);
  return parts.slice(-2).join('/');
}

function loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir) {
  const ids = new Set();
  let brainConvDir = '';
  if (transcriptPath) {
    const logsDir = dirname(transcriptPath);
    const sysGenDir = dirname(logsDir);
    if (basename(logsDir) === 'logs' && basename(sysGenDir) === '.system_generated') {
      brainConvDir = dirname(sysGenDir);
    }
  }
  if (!brainConvDir && conversationId) {
    brainConvDir = join(getAntigravityRoot(appDataDir), 'brain', conversationId);
  }
  if (!brainConvDir) return ids;

  const subDir = join(brainConvDir, '.system_generated', 'subagents');
  if (!existsSync(subDir)) return ids;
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
  if (prompt.length < 20) return false;

  if (REVIEW_ROLE_RE.test(typeName) || REVIEW_ROLE_RE.test(role)) {
    return true;
  }
  if ((typeName === 'research' || typeName === 'self') && REVIEW_STRONG_PROMPT_RE.test(prompt)) {
    return true;
  }
  return false;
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
    if (lower === 'edit_file') {
      const edits = unwrapArray(args.Edits ?? args.edits);
      if (edits.length > 0) {
        for (const item of edits) {
          lines += countChangedLines(
            unwrapString(item?.Target ?? item?.target),
            unwrapString(item?.Replacement ?? item?.replacement)
          );
        }
      } else {
        lines = countChangedLines(
          unwrapString(args.Target ?? args.target),
          unwrapString(args.Replacement ?? args.replacement)
        );
      }
    } else if (lower === 'write_file' || lower === 'write_to_file') {
      lines = Math.max(1, countTextLines(unwrapString(args.Content ?? args.content ?? args.CodeContent)));
    } else if (lower === 'replace_file_content') {
      lines = countChangedLines(
        unwrapString(args.TargetContent ?? args.targetContent),
        unwrapString(args.ReplacementContent ?? args.replacementContent)
      );
    } else if (lower === 'multi_replace_file_content') {
      const chunks = unwrapArray(args.ReplacementChunks ?? args.replacementChunks);
      if (chunks.length > 0) {
        for (const ch of chunks) {
          lines += countChangedLines(
            unwrapString(ch?.TargetContent ?? ch?.targetContent),
            unwrapString(ch?.ReplacementContent ?? ch?.replacementContent)
          );
        }
      } else {
        lines = 10;
      }
    } else if (lower === 'apply_patch' || lower === 'patch_file') {
      lines = countPatchChangedLines(unwrapString(args.Patch ?? args.patch ?? args.Content ?? args.content));
    } else {
      lines = 10;
    }

    actions.push({ type: 'write', path: p, lines: Math.max(1, lines) });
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
        if (typeof item.create === 'string') {
          lines = Math.max(1, countTextLines(item.create));
        } else if (Array.isArray(item.hunks) && item.hunks.length > 0) {
          for (const h of item.hunks) {
            lines += countChangedLines(unwrapString(h?.target), unwrapString(h?.replacement));
          }
        } else {
          lines = 10;
        }
        actions.push({ type: 'write', path: fullPath, lines: Math.max(1, lines) });
      }
    } else if (typeof args.edits === 'string' && args.edits.trim()) {
      for (const p of extractPathsFromTruncatedEdits(args.edits, cwd)) {
        sawPath = true;
        actions.push({ type: 'write', path: p, lines: 12 });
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
          if (typeof item?.create === 'string') {
            lines = Math.max(1, countTextLines(item.create));
          } else if (Array.isArray(item?.hunks) && item.hunks.length > 0) {
            for (const h of item.hunks) {
              lines += countChangedLines(unwrapString(h?.target), unwrapString(h?.replacement));
            }
          } else {
            lines = 10;
          }
          actions.push({ type: 'write', path: fullPath, lines: Math.max(1, lines) });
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
      message.length >= 15
    ) {
      actions.push({ type: 'review', label: `re-review(${recipient.slice(0, 8)})` });
    }
    return actions;
  }

  if (lower === 'run_workflow') {
    const desc = unwrapString(args.Description ?? args.description).trim();
    const script = unwrapString(args.Script ?? args.script).trim();
    if ((REVIEW_ROLE_RE.test(desc) || REVIEW_STRONG_PROMPT_RE.test(desc)) && /\bagent\s*\(/.test(script)) {
      actions.push({ type: 'review', label: `workflow:${desc.slice(0, 32)}` });
    }
    return actions;
  }

  return actions;
}

/**
 * 分析当前轮 transcript 轨迹，判断是否达到日常代码审查门槛及最后改动后是否已完成有效独立盲审
 */
export function analyzeCurrentTurnDailyReview(entries, {
  minSubstantiveFiles = 3,
  minChangedLines = 60,
  knownReviewSubagentIds = new Set()
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const turnEntries = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;

  let seq = 0;
  const writes = [];
  const reviews = [];
  let pendingTruncatedBatchEdits = 0;

  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    const stepIndex = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;

    if (
      pendingTruncatedBatchEdits > 0 &&
      typeUpper === 'GENERIC' &&
      typeof entry.content === 'string' &&
      entry.content.includes('Applied edits to ')
    ) {
      pendingTruncatedBatchEdits -= 1;
      for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
        if (isSubstantiveCodePath(p)) {
          seq += 1;
          writes.push({
            seq,
            stepIndex,
            fileKey: normalizeFileKey(p),
            rawPath: normalizeRawFilePath(p),
            displayPath: toDisplayFileLabel(p),
            lines: 12
          });
        }
      }
      continue;
    }

    if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    for (const tc of entry.tool_calls) {
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const actions = extractDailyReviewActions(tc.name, tc.args ?? tc.arguments ?? tc.input, knownReviewSubagentIds);
      for (const act of actions) {
        seq += 1;
        if (act.type === 'truncated_batch_edit') {
          pendingTruncatedBatchEdits += 1;
        } else if (act.type === 'write') {
          if (isSubstantiveCodePath(act.path)) {
            writes.push({
              seq,
              stepIndex,
              fileKey: normalizeFileKey(act.path),
              rawPath: normalizeRawFilePath(act.path),
              displayPath: toDisplayFileLabel(act.path),
              lines: act.lines
            });
          }
        } else if (act.type === 'review') {
          reviews.push({ seq, stepIndex, label: act.label });
        }
      }
    }
  }

  if (writes.length === 0) {
    return {
      hasSubstantiveWrite: false,
      meetsThreshold: false,
      needsReview: false,
      reasonCode: 'no_substantive_write',
      substantiveFileCount: 0,
      substantiveFiles: [],
      frontendFiles: [],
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
  const writeAnchor = `${lastWrite.stepIndex}_${lastWrite.seq}`;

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
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      postReviewNewFiles: [],
      postReviewChangedLines: 0,
      reviewCount: 0
    };
  }

  const latestReview = postStartReviews[postStartReviews.length - 1];
  if (latestReview.seq > lastWrite.seq) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: false,
      reasonCode: 'reviewed',
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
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
  let postReviewChangedLines = 0;
  for (const w of writes) {
    if (w.seq > latestReview.seq) {
      postReviewChangedLines += w.lines;
      if (!reviewedKeys.has(w.fileKey) && !postReviewNewFileMap.has(w.fileKey)) {
        postReviewNewFileMap.set(w.fileKey, w.displayPath);
      }
    }
  }

  const postReviewNewFiles = [...postReviewNewFileMap.values()];
  if (postReviewNewFiles.length === 0 && postReviewChangedLines < minChangedLines) {
    return {
      hasSubstantiveWrite: true,
      meetsThreshold: true,
      needsReview: false,
      reasonCode: 'targeted_fix_after_review',
      substantiveFileCount,
      substantiveFiles,
      frontendFiles,
      changedLines: totalChangedLines,
      writeAnchor,
      postReviewNewFiles: [],
      postReviewChangedLines,
      reviewCount: postStartReviews.length
    };
  }

  return {
    hasSubstantiveWrite: true,
    meetsThreshold: true,
    needsReview: true,
    reasonCode: 'modified_after_review',
    substantiveFileCount,
    substantiveFiles,
    frontendFiles,
    changedLines: totalChangedLines,
    writeAnchor,
    postReviewNewFiles,
    postReviewChangedLines,
    reviewCount: postStartReviews.length
  };
}

function isSwarmManagedSession(payload, ctx, { hierarchy, children } = {}) {
  const { dataDir, now = Date.now() } = ctx;
  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasSwarmSlashCommand(lastUserInput)) return true;
  if (hierarchy?.treeHasActiveSwarm) return true;
  if (children?.hasNonMonitorWorker) return true;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return false;
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  if (binding || wsHint) {
    const bpPath = resolveBlueprintPath(conversationId, {
      workspaceRoot: wsHint,
      workspacePaths: payload?.workspacePaths,
      cwd: payload?.cwd,
      dataDir,
      now
    });
    const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
    if (
      bp &&
      (bp.status === 'ready' || bp.status === 'executing') &&
      ((bp.activeConversationId && bp.activeConversationId === conversationId) ||
        (!bp.activeConversationId && binding?.blueprintPath === bpPath))
    ) {
      return true;
    }
  }
  return false;
}

function isLowQuotaProtected(conversationId, ctx) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return false;
  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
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

function buildDailyReviewGateReason({
  exitKind,
  analysis,
  minSubstantiveFiles,
  minChangedLines,
  attemptNumber,
  maxIntercepts,
  reviewSkillPath,
  checklistPaths,
  frontendFiles = [],
  uiCraftSkillPath = '',
  uiAuditText = ''
}) {
  const isCommit = exitKind === 'commit';
  const header = isCommit
    ? '【天工日常代码审查门禁·提交前拦截】拦截直接 git commit'
    : '【天工日常代码审查门禁·收尾兜底】拦截未经独立盲审直接收尾';

  const fileList = analysis.substantiveFiles.join('、') || '实质源码';
  const deltaSummary = analysis.reasonCode === 'modified_after_review'
    ? (analysis.postReviewNewFiles.length > 0
        ? `上次审查后又新增修改了未审文件（${analysis.postReviewNewFiles.join('、')}，审后约 ${analysis.postReviewChangedLines} 行）`
        : `上次审查后又大幅改动了约 ${analysis.postReviewChangedLines} 行（>= 阈值 ${minChangedLines} 行）`)
    : `本轮已改动 ${analysis.substantiveFileCount} 个实质文件（约 ${analysis.changedLines} 行，触发阈值 >= ${minSubstantiveFiles} 文件或 >= ${minChangedLines} 行），尚无实质改动后的独立审查记录`;

  const lines = [
    `${header}：${deltaSummary}。`,
    `- 本轮实质改动文件：${fileList}`,
    `- 审查规范（按需 read_file，严禁自审或拿探索子代理凑数）：${reviewSkillPath}`
  ];

  if (checklistPaths.length > 0) {
    lines.push(`- 项目自检清单（必须传给审查专家逐条核对）：${checklistPaths.join('、')}`);
  } else {
    lines.push('- 项目自检清单：当前未发现 docs/review-checklist.md 或 .claude/review-checklist.md（如审出新类型架构暗病，修完建议沉淀）。');
  }

  if (uiCraftSkillPath && frontendFiles.length > 0) {
    const uiLabels = frontendFiles.slice(0, 6).map((p) => toDisplayFileLabel(p)).join('、');
    lines.push(
      `- 前端交互工艺规范（涉前端改动 ${uiLabels}，请审查员一并按需 read_file 核查交互状态完整度与模板味）：${uiCraftSkillPath}`
    );
    if (uiAuditText) {
      lines.push(`- 前端静态扫描线索（请审查员对照核实 file:line，确认属实一并纳入修复清单）：\n${uiAuditText}`);
    }
  }

  lines.push(
    '- 请立即按变动类型派出 1–3 名正交对抗只读审查子代理（invoke_subagent, TypeName: "research", Model: "flash"，Role 含 Reviewer/Auditor/审查，Prompt 带改动文件清单与自检清单路径），重点交叉核查：状态机/并发/静默失败、与未改既有文件的耦合与宿主边界、规格符合度与测试反证。',
    '- 收到报告后由主会话逐条 read_file 核实并修复确认问题，重跑构建/单测后即可正常提交或收尾（单次跳过请在用户消息中附带 #skip-review）。'
  );

  if (attemptNumber >= 2) {
    lines.push(
      `【第 ${attemptNumber}/${maxIntercepts} 次警告】检测到同一批代码仍未补充独立审查子代理即再次尝试${isCommit ? '提交' : '收尾'}，请勿跳过审查直接敷衍结束。`
    );
  }

  return lines.join('\n');
}

function evaluateDailyReviewCore(exitKind, payload, ctx, { getHierarchy, getChildren } = {}) {
  const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  const dr = qg?.dailyReview;
  if (!settings?.enabled || !qg?.enabled || !dr || dr.enabled === false) return null;
  if (exitKind === 'commit' && dr.commitGateEnabled === false) return null;
  if (exitKind === 'stop' && dr.stopGateEnabled === false) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-review')) return null;

  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  const children = typeof getChildren === 'function' ? getChildren() : null;
  if (isSwarmManagedSession(payload, ctx, { hierarchy, children })) return null;

  // 低配额保护区放行，避免与低配额禁新派子代理互相死锁
  if (isLowQuotaProtected(conversationId, ctx)) return null;

  const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
  if (!transcriptPath) return null;

  const rawEntries = readTranscriptTailEntries(transcriptPath);
  if (rawEntries.length === 0) return null;

  const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);
  const knownReviewSubagentIds = loadKnownReviewSubagentIds(transcriptPath, conversationId, appDataDir);

  const minSubstantiveFiles = clampInt(dr.minSubstantiveFiles, 1, 50, 3);
  const minChangedLines = clampInt(dr.minChangedLines, 10, 5000, 60);
  const maxIntercepts = clampInt(dr.maxInterceptsPerBatch, 1, 5, 2);

  const analysis = analyzeCurrentTurnDailyReview(entries, {
    minSubstantiveFiles,
    minChangedLines,
    knownReviewSubagentIds
  });
  if (!analysis.needsReview) return null;

  const stateKey = `${conversationId}::dailyReviewIntercept::${analysis.writeAnchor}`;
  const prev = getStateKey(stateKey, { dataDir, now });
  const prevCount = Number(prev?.count || 0);
  if (prevCount >= maxIntercepts) {
    return null;
  }

  const nextCount = prevCount + 1;
  markStateKey(stateKey, {
    count: nextCount,
    lastExit: exitKind,
    writeAnchor: analysis.writeAnchor,
    files: analysis.substantiveFiles,
    changedLines: analysis.changedLines
  }, { dataDir, now });

  const reviewSkillPath = resolveReviewSkillPath();
  const checklistPaths = resolveProjectChecklistPaths(payload);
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

  const reason = buildDailyReviewGateReason({
    exitKind,
    analysis,
    minSubstantiveFiles,
    minChangedLines,
    attemptNumber: nextCount,
    maxIntercepts,
    reviewSkillPath,
    checklistPaths,
    frontendFiles,
    uiCraftSkillPath,
    uiAuditText
  });

  const isCommit = exitKind === 'commit';
  appendEvent({
    ts: now,
    event: isCommit ? 'PreToolUse' : 'Stop',
    rule: isCommit ? 'daily_review_before_commit' : 'stop_require_daily_review',
    action: isCommit ? 'deny' : 'continue',
    conversationId,
    target: `${analysis.substantiveFileCount} 文件 / 约 ${analysis.changedLines} 行`,
    reason: isCommit
      ? `非 Swarm 中大型实质改动未经独立审查即尝试 git commit（第 ${nextCount}/${maxIntercepts} 次拦截）`
      : `非 Swarm 中大型实质改动未经独立审查即尝试收尾（第 ${nextCount}/${maxIntercepts} 次兜底）`
  }, { dataDir });

  return {
    decision: isCommit ? 'deny' : 'continue',
    reason
  };
}

/**
 * 出口 A：PreToolUse -> run_command(git commit) 日常代码审查拦截门禁
 */
export function evaluateDailyReviewCommitGate(payload, args, ctx, { getHierarchy, getChildren } = {}) {
  const commandText = unwrapString(args?.CommandLine ?? args?.command ?? args?.cmd);
  if (!isGitCommitCommand(commandText)) return null;
  return evaluateDailyReviewCore('commit', payload, ctx, { getHierarchy, getChildren });
}

/**
 * 出口 B：Stop 日常代码审查兜底门禁（覆盖改完不 commit 直接收尾）
 */
export function evaluateDailyReviewStopGate(payload, ctx, { getHierarchy, getChildren } = {}) {
  return evaluateDailyReviewCore('stop', payload, ctx, { getHierarchy, getChildren });
}
