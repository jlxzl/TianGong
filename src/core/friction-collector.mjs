/**
 * 天工（TianGong）确定性摩擦采集器（Sidecar 后台周期执行）
 * - 增量扫描近 24h 活跃、最多 20 个 Antigravity 会话的 transcript.jsonl 尾部（不整文件读取超大文件）
 * - 增量读取 ${PLUGIN_DATA}/events.jsonl（支持滚动压缩检测）提取 gate_intercept / escape_hatch
 * - 同步消化 pending-signals.jsonl 归并后的 memory_hit（回写 hit_count / last_hit_ms）与 user_correction（#memory-stale）
 * - 全链路 Fail-Open、零第三方依赖、UTF-8 无 BOM、遇 CLI 独占锁自动跳过
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync
} from 'node:fs';
import { join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry
} from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  readConversationSummaries
} from './antigravity-db.mjs';
import {
  ERROR_SIGNAL_RE,
  classifyErrorCategory,
  computeErrorFingerprint,
  extractErrorFocusText,
  normalizeErrorText
} from './error-fingerprint.mjs';
import { getEventsPath } from './events.mjs';
import {
  EVOLVE_CONVERSATION_TITLE_PREFIX,
  EVOLVE_PROMPT_MARKER
} from './evolution-contract.mjs';
import {
  backfillSignalWorkspaces,
  checkExclusiveLockSkip,
  consumeMemoryFeedbackSignals,
  insertFrictionSignals,
  listConversationsMissingWorkspace,
  listRecordedWorkspaceMetas,
  mergePendingSignalsFile
} from './evolution-store.mjs';
import {
  computeSignalUid,
  resolvePluginDataDir
} from './friction-log.mjs';
import {
  extractCommandProgram,
  isSafeConversationId,
  unwrapJsonString
} from './insights-contract.mjs';
import { workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

export const DEFAULT_MAX_SESSIONS = 20;
export const DEFAULT_WINDOW_MS = 24 * 3600 * 1000;
export const DEFAULT_REPEAT_EDIT_THRESHOLD = 4;
const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_EVENTS_CHUNK_BYTES = 512 * 1024;
const MAX_STORED_SESSIONS = 200;
const SESSION_STATE_TTL_MS = 7 * 24 * 3600 * 1000;
const FAILED_CMD_TTL_MS = 2 * 3600 * 1000;
const MAX_PENDING_TOOL_CALLS = 32;
const MAX_RECENT_FAILED_CMDS = 16;
const MAX_EDIT_TRACKED_FILES = 120;
const TRANSCRIPT_HEAD_BYTES = 64 * 1024;
const BACKFILL_SCAN_BYTES = 2 * 1024 * 1024;
const BACKFILL_BATCH = 20;
const BACKFILL_LIST_LIMIT = 200;
const BACKFILL_RETRY_MS = 6 * 3600 * 1000;
const BACKFILL_TRIED_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BACKFILL_TRIED = 200;
const GIT_ROOT_MAX_DEPTH = 12;

const COMMAND_TOOLS = new Set([
  'run_command',
  'execute_command',
  'bash',
  'pwsh',
  'shell'
]);
const BATCH_CHECK_TOOLS = new Set([
  'fast_run_checks',
  'mcp_agy-fast_fast_run_checks',
  'mcp__agy-fast__fast_run_checks'
]);
const DIRECT_EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'patch_file',
  'apply_patch'
]);
const BATCH_EDIT_TOOLS = new Set([
  'apply_edits',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const COMMAND_EXIT_CODE_RE = /Command exited with code (\d+)/i;
const COMMAND_EXIT_CODE_HEAD_RE = /^Command exited with code \d+/i;
const COMMAND_BACKGROUND_RE = /^(?:Command running in background|Started background command|Background command ID|Tool is running as a background task)/i;
const ESCAPE_TAG_RE = /(?:^|[^a-z0-9_-])(#(?:skip-[a-z0-9-]+|force|allow-danger|allow-3p|continue|memory-stale))(?![a-z0-9_-])/i;
const HEADER_PREFIX_RE = /^(?:Created At|Completed At):\s*[^\r\n]*\r?\n?/gim;
const ANSI_STRIP_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g;
const COMMAND_SUBRUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx']);

/**
 * 获取摩擦采集器增量水位状态文件路径：${PLUGIN_DATA}/friction-collector-state.json
 */
export function getFrictionCollectorStatePath(dataDir) {
  return join(resolvePluginDataDir(dataDir), 'friction-collector-state.json');
}

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function parseEntryTimestampMs(entry, fallbackTs) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return Math.trunc(entry.ts);
  }
  const rawDate = entry?.created_at || entry?.timestamp;
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = Date.parse(rawDate);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return fallbackTs;
}

function parseToolArgs(raw) {
  const unwrapped = unwrapJsonString(raw);
  if (!unwrapped || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) return {};
  const out = {};
  for (const [k, v] of Object.entries(unwrapped)) {
    out[k] = unwrapJsonString(v);
  }
  return out;
}

function unwrapText(val) {
  const unwrapped = unwrapJsonString(val);
  return typeof unwrapped === 'string' ? unwrapped.trim() : '';
}

function unwrapArray(val) {
  const unwrapped = unwrapJsonString(val);
  return Array.isArray(unwrapped) ? unwrapped : [];
}

function unwrapBool(val) {
  const unwrapped = unwrapJsonString(val);
  if (typeof unwrapped === 'boolean') return unwrapped;
  if (typeof unwrapped === 'string') return unwrapped.trim().toLowerCase() === 'true';
  return false;
}

function resolveFilePathWithCwd(rawPath, cwd) {
  const cleaned = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!cleaned) return '';
  if (/^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/')) {
    return cleaned;
  }
  const base = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!base) return cleaned;
  return `${base}/${cleaned.replace(/^\.\//, '')}`;
}

export function canonicalEditFileKey(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return '';
  return (/^[A-Za-z]:\//.test(norm) || process.platform === 'win32') ? norm.toLowerCase() : norm;
}

/**
 * 判断路径是否属于代理自身的会话产物或临时目录（不计入项目反复编辑摩擦）
 */
export function isAgentScratchPath(rawPath) {
  const p = String(rawPath || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!p) return false;
  return p.includes('/.gemini/antigravity/brain/') ||
    p.includes('/.system_generated/') ||
    p.includes('/appdata/local/temp/') ||
    p.startsWith('/tmp/');
}

function extractPathsFromTruncatedEdits(rawEdits, cwd) {
  if (typeof rawEdits !== 'string' || !rawEdits) return [];
  const out = [];
  const re = /"path"\s*:\s*"((?:\\.|[^"\\])+)"/g;
  let m;
  while ((m = re.exec(rawEdits)) !== null) {
    try {
      const p = JSON.parse(`"${m[1]}"`);
      if (p) out.push(resolveFilePathWithCwd(p, cwd));
    } catch {
      // 忽略异常转义片段
    }
  }
  return out;
}

function extractAppliedEditPathsFromGeneric(content) {
  if (typeof content !== 'string' || !content.includes('Applied edits to ')) return [];
  const out = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^-\s+([^:\r\n]+?):\s+(?:updated|created|overwritten)\b/i.exec(line.trim());
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

/**
 * 从单条 PLANNER_RESPONSE 中提取有序工具调用意图（命令与文件编辑）
 */
export function extractToolCallsFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return [];
  if (String(entry.type || '').toUpperCase() !== 'PLANNER_RESPONSE') return [];
  if (!Array.isArray(entry.tool_calls)) return [];

  const calls = [];
  for (const tc of entry.tool_calls) {
    if (!tc || typeof tc !== 'object') continue;
    const rawName = String(tc.name || '').trim();
    if (!rawName) continue;
    const lower = rawName.toLowerCase();
    const args = parseToolArgs(tc.args ?? tc.arguments ?? tc.input);
    const cwd = unwrapText(args.cwd ?? args.Cwd);

    if (COMMAND_TOOLS.has(lower)) {
      const cmd = unwrapText(
        args.CommandLine ?? args.commandLine ?? args.command ?? args.Command ?? args.cmd ?? args.script
      );
      calls.push({
        kind: cmd ? 'command' : 'other',
        toolName: rawName,
        command: cmd,
        program: cmd ? extractCommandProgram(cmd) : '',
        cwd,
        editPaths: []
      });
      continue;
    }

    if (BATCH_CHECK_TOOLS.has(lower)) {
      const cmds = [];
      for (const item of unwrapArray(args.commands)) {
        const c = typeof item === 'string'
          ? item.trim()
          : unwrapText(item?.command ?? item?.CommandLine ?? item?.cmd);
        if (c) cmds.push(c);
      }
      const joined = cmds.join(' && ');
      calls.push({
        kind: joined ? 'command' : 'other',
        toolName: rawName,
        command: joined,
        program: cmds[0] ? extractCommandProgram(cmds[0]) : '',
        cwd,
        editPaths: []
      });
      continue;
    }

    if (DIRECT_EDIT_TOOLS.has(lower)) {
      const p = unwrapText(
        args.TargetFile ??
        args.Path ??
        args.path ??
        args.AbsolutePath ??
        args.absolute_path ??
        args.filePath ??
        args.file_path
      );
      const resolved = p ? resolveFilePathWithCwd(p, cwd) : '';
      calls.push({
        kind: 'edit',
        toolName: rawName,
        command: '',
        program: '',
        cwd,
        editPaths: resolved ? [resolved] : []
      });
      continue;
    }

    if (BATCH_EDIT_TOOLS.has(lower)) {
      const editPaths = [];
      let truncatedBatchEdit = false;
      if (!unwrapBool(args.dryRun)) {
        const editsArr = unwrapArray(args.edits);
        if (editsArr.length > 0) {
          for (const item of editsArr) {
            if (!item || typeof item !== 'object') continue;
            const p = unwrapText(item.path ?? item.Path ?? item.filePath);
            if (p) editPaths.push(resolveFilePathWithCwd(p, cwd));
          }
        } else if (typeof args.edits === 'string' && args.edits.trim()) {
          const parsedPaths = extractPathsFromTruncatedEdits(args.edits, cwd);
          if (parsedPaths.length > 0) {
            editPaths.push(...parsedPaths);
          } else {
            truncatedBatchEdit = true;
          }
        }
      }
      const verifyCmd = unwrapText(args.verify);
      calls.push({
        kind: verifyCmd ? 'command' : 'edit',
        toolName: rawName,
        command: verifyCmd,
        program: verifyCmd ? extractCommandProgram(verifyCmd) : '',
        cwd,
        editPaths,
        truncatedBatchEdit
      });
      continue;
    }

    if (lower === 'call_mcp_tool') {
      const innerTool = unwrapText(args.ToolName ?? args.toolName);
      const innerArgs = parseToolArgs(args.Arguments ?? args.arguments);
      const innerCwd = unwrapText(innerArgs.cwd ?? innerArgs.Cwd) || cwd;
      if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
        const editPaths = [];
        if (!unwrapBool(innerArgs.dryRun)) {
          for (const item of unwrapArray(innerArgs.edits)) {
            const p = unwrapText(item?.path ?? item?.Path ?? item?.filePath);
            if (p) editPaths.push(resolveFilePathWithCwd(p, innerCwd));
          }
        }
        const verifyCmd = unwrapText(innerArgs.verify);
        calls.push({
          kind: verifyCmd ? 'command' : 'edit',
          toolName: innerTool,
          command: verifyCmd,
          program: verifyCmd ? extractCommandProgram(verifyCmd) : '',
          cwd: innerCwd,
          editPaths
        });
        continue;
      }
      if (/^(?:fast_)?run_checks$/i.test(innerTool)) {
        const cmds = [];
        for (const item of unwrapArray(innerArgs.commands)) {
          const c = typeof item === 'string' ? item.trim() : unwrapText(item?.command ?? item?.CommandLine);
          if (c) cmds.push(c);
        }
        const joined = cmds.join(' && ');
        calls.push({
          kind: joined ? 'command' : 'other',
          toolName: innerTool,
          command: joined,
          program: cmds[0] ? extractCommandProgram(cmds[0]) : '',
          cwd: innerCwd,
          editPaths: []
        });
        continue;
      }
    }

    calls.push({
      kind: 'other',
      toolName: rawName,
      command: '',
      program: '',
      cwd,
      editPaths: []
    });
  }

  return calls;
}

function stripLeadingCommandPrefix(rawCmd) {
  let text = String(rawCmd || '').trim();
  const cdPrefix = /^(?:cd\s+(?:\/d\s+)?(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*)+/i;
  text = text.replace(cdPrefix, '').trim();
  return text;
}

function extractTargetTokens(rawCmd) {
  const prog = extractCommandProgram(rawCmd);
  const cleaned = stripLeadingCommandPrefix(unwrapJsonString(rawCmd)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return { prog, tokens: [] };

  const parts = cleaned.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  const rawTokens = parts.map((p) => p.replace(/^['"]|['"]$/g, ''));

  // 跳过前缀环境变量赋值与程序名本身
  let startIdx = 0;
  while (startIdx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[startIdx])) {
    startIdx += 1;
  }
  if (startIdx < rawTokens.length) startIdx += 1;

  const nonFlags = [];
  for (let i = startIdx; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (!tok || tok === '--') {
      if (tok === '--') break;
      continue;
    }
    if (tok.startsWith('-')) {
      // 跳过典型带值选项的参数（如 -File foo.ps1 不跳过目标文件名，-Filter / -k 仅保留有意义的脚本路径）
      if (/^-(?:file|f)$/i.test(tok) && i + 1 < rawTokens.length) {
        nonFlags.push(rawTokens[i + 1].replace(/\\/g, '/').toLowerCase());
        i += 1;
      }
      continue;
    }
    nonFlags.push(tok.replace(/\\/g, '/').toLowerCase());
    if (nonFlags.length >= 2) break;
  }

  return { prog, tokens: nonFlags };
}

/**
 * 判断后续成功命令是否与先前失败命令属同一命令或同一目标（供 cmd_fail_then_fix 配对）
 */
export function isSameCommandTarget(failedCmd, successCmd) {
  const normA = String(failedCmd || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const normB = String(successCmd || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const parsedA = extractTargetTokens(failedCmd);
  const parsedB = extractTargetTokens(successCmd);
  if (!parsedA.prog || parsedA.prog !== parsedB.prog) return false;

  if (parsedA.tokens.length === 0) {
    return true;
  }
  if (parsedB.tokens.length === 0) {
    return false;
  }

  if (COMMAND_SUBRUNNERS.has(parsedA.prog) && (parsedA.tokens[0] === 'run' || parsedA.tokens[0] === 'exec')) {
    if (parsedB.tokens[0] === parsedA.tokens[0]) {
      return parsedA.tokens[1] ? parsedA.tokens[1] === parsedB.tokens[1] : true;
    }
    // 兼容 npm run test 与 npm test
    const scriptA = parsedA.tokens[1] || '';
    return Boolean(scriptA && parsedB.tokens[0] === scriptA);
  }
  if (COMMAND_SUBRUNNERS.has(parsedB.prog) && (parsedB.tokens[0] === 'run' || parsedB.tokens[0] === 'exec')) {
    const scriptB = parsedB.tokens[1] || '';
    return Boolean(scriptB && parsedA.tokens[0] === scriptB);
  }

  return parsedA.tokens[0] === parsedB.tokens[0];
}

/**
 * 解析 GENERIC 命令输出判定成功/失败/中性
 */
export function extractCommandOutcome(content) {
  const raw = typeof content === 'string' ? content : '';
  if (!raw.trim()) return { kind: 'neutral', exitCode: null, cleanText: '', multilineText: '' };

  const withoutHeaders = raw.replace(HEADER_PREFIX_RE, '').trim();
  const multilineText = withoutHeaders.replace(ANSI_STRIP_RE, '').trim();
  const cleanText = multilineText.replace(/\s+/g, ' ').trim();
  if (!cleanText) return { kind: 'neutral', exitCode: null, cleanText: '', multilineText: '' };

  if (!COMMAND_EXIT_CODE_HEAD_RE.test(withoutHeaders)) {
    // 钩子拦截（已由 gate_intercept 记录）与错配到命令的其他工具输出（如 read_file 正文）均不是命令失败
    const category = classifyErrorCategory(multilineText);
    if (category === 'noise_hook_denied' || category === 'noise_misattributed_output') {
      return { kind: 'neutral', exitCode: null, cleanText, multilineText };
    }
  }

  const exitMatch = COMMAND_EXIT_CODE_RE.exec(withoutHeaders);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  if (exitCode === 0) {
    return { kind: 'success', exitCode: 0, cleanText, multilineText };
  }

  if (exitCode === null && COMMAND_BACKGROUND_RE.test(multilineText)) {
    return { kind: 'background', exitCode: null, cleanText, multilineText };
  }

  if (ERROR_SIGNAL_RE.test(cleanText)) {
    return { kind: 'fail', exitCode, cleanText, multilineText };
  }

  if (exitCode !== null && exitCode > 0) {
    // 非零退出但无错误关键词（如 rg/grep 无匹配返回 1），不误报为 cmd_fail，也不视作成功修复
    return { kind: 'neutral', exitCode, cleanText, multilineText };
  }

  return { kind: 'success', exitCode: 0, cleanText, multilineText };
}

function createEmptySessionState(convId) {
  return {
    offset: 0,
    lastMtimeMs: 0,
    lastSeenMs: 0,
    workspaceHash: '',
    pendingToolCalls: [],
    lastCommand: null,
    recentFailedCmds: [],
    editCounts: {},
    emittedRepeats: [],
    evolveChecked: false,
    evolveExcluded: false
  };
}

function sanitizeSessionState(raw, convId) {
  const base = createEmptySessionState(convId);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  base.offset = Number.isFinite(Number(raw.offset)) && Number(raw.offset) >= 0 ? Math.trunc(Number(raw.offset)) : 0;
  base.lastMtimeMs = Number.isFinite(Number(raw.lastMtimeMs)) && Number(raw.lastMtimeMs) >= 0 ? Math.trunc(Number(raw.lastMtimeMs)) : 0;
  base.lastSeenMs = Number.isFinite(Number(raw.lastSeenMs)) && Number(raw.lastSeenMs) >= 0 ? Math.trunc(Number(raw.lastSeenMs)) : 0;
  base.workspaceHash = typeof raw.workspaceHash === 'string' ? raw.workspaceHash.trim() : '';
  base.pendingToolCalls = Array.isArray(raw.pendingToolCalls) ? raw.pendingToolCalls.slice(-MAX_PENDING_TOOL_CALLS) : [];
  base.lastCommand = raw.lastCommand && typeof raw.lastCommand === 'object' ? raw.lastCommand : null;
  base.recentFailedCmds = Array.isArray(raw.recentFailedCmds) ? raw.recentFailedCmds.slice(-MAX_RECENT_FAILED_CMDS) : [];
  if (raw.editCounts && typeof raw.editCounts === 'object' && !Array.isArray(raw.editCounts)) {
    for (const [k, v] of Object.entries(raw.editCounts).slice(0, MAX_EDIT_TRACKED_FILES)) {
      const cnt = Number(v);
      if (k && Number.isFinite(cnt) && cnt > 0) {
        base.editCounts[k] = Math.trunc(cnt);
      }
    }
  }
  if (Array.isArray(raw.emittedRepeats)) {
    base.emittedRepeats = raw.emittedRepeats.map((s) => String(s)).filter(Boolean).slice(-MAX_EDIT_TRACKED_FILES);
  }
  base.evolveChecked = raw.evolveChecked === true;
  base.evolveExcluded = raw.evolveExcluded === true;
  return base;
}

/**
 * 从有序 transcript 条目数组中提取摩擦信号（cmd_fail / cmd_fail_then_fix / repeat_file_edit）
 * 纯函数风格更新 sessionState，供增量扫描与单元测试共用
 */
export function extractTranscriptFrictionSignals(
  entries,
  sessionState,
  {
    conversationId = '',
    workspaceHash = '',
    now = Date.now(),
    repeatThreshold = DEFAULT_REPEAT_EDIT_THRESHOLD
  } = {}
) {
  const signals = [];
  if (!Array.isArray(entries) || entries.length === 0) return signals;

  const fallbackTs = normalizeNowMs(now);
  const emittedSet = new Set(sessionState.emittedRepeats || []);
  const pendingQueue = Array.isArray(sessionState.pendingToolCalls) ? sessionState.pendingToolCalls : [];
  const failedList = Array.isArray(sessionState.recentFailedCmds) ? sessionState.recentFailedCmds : [];

  const recordFileEdit = (rawFilePath, entryTs, toolName) => {
    if (isAgentScratchPath(rawFilePath)) return;
    const key = canonicalEditFileKey(rawFilePath);
    if (!key) return;
    if (Object.keys(sessionState.editCounts).length >= MAX_EDIT_TRACKED_FILES && !(key in sessionState.editCounts)) {
      return;
    }
    const nextCount = (Number(sessionState.editCounts[key]) || 0) + 1;
    sessionState.editCounts[key] = nextCount;

    if (nextCount >= repeatThreshold && !emittedSet.has(key)) {
      emittedSet.add(key);
      const displayPath = String(rawFilePath || '').trim().replace(/\\/g, '/').slice(0, 240);
      const fp = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
      signals.push({
        uid: computeSignalUid({
          ts: entryTs,
          conversationId,
          signalType: 'repeat_file_edit',
          target: displayPath,
          fingerprint: fp
        }),
        ts: entryTs,
        workspaceHash,
        conversationId,
        signalType: 'repeat_file_edit',
        target: displayPath,
        fingerprint: fp,
        payload: {
          filePath: displayPath,
          editCount: nextCount,
          toolName: String(toolName || '')
        }
      });
    }
  };

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    const entryTs = parseEntryTimestampMs(entry, fallbackTs);

    if (typeUpper === 'PLANNER_RESPONSE') {
      const calls = extractToolCallsFromEntry(entry);
      for (const call of calls) {
        if (!workspaceHash && call.cwd) {
          try {
            const derived = computeWorkspaceHash(call.cwd, { requireExists: false });
            if (derived) workspaceHash = derived;
          } catch {
            // 忽略非法路径
          }
        }
        if (call.editPaths.length > 0) {
          for (const p of call.editPaths) {
            recordFileEdit(p, entryTs, call.toolName);
          }
        }
        if (call.kind === 'command' && call.command) {
          sessionState.lastCommand = {
            command: call.command,
            program: call.program,
            ts: entryTs
          };
        }
        pendingQueue.push({
          kind: call.kind,
          toolName: call.toolName,
          command: call.command,
          program: call.program,
          truncatedBatchEdit: Boolean(call.truncatedBatchEdit),
          ts: entryTs
        });
        if (pendingQueue.length > MAX_PENDING_TOOL_CALLS) {
          pendingQueue.shift();
        }
      }
      continue;
    }

    if (typeUpper === 'GENERIC' && typeof entry.content === 'string') {
      let matchedCall = pendingQueue.length > 0 ? pendingQueue.shift() : null;

      // 若截断批量编辑在工具参数中未解析出路径，从紧随其后的 GENERIC Applied edits 补齐计数
      if (matchedCall?.truncatedBatchEdit && entry.content.includes('Applied edits to ')) {
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          recordFileEdit(p, entryTs, matchedCall.toolName);
        }
        continue;
      }

      const contentNoHeaders = entry.content.replace(HEADER_PREFIX_RE, '').trim();
      // 仅在输出以命令结果头开头时才视为命令输出，避免 read_file 等工具返回的文件正文中恰好含有该字样时被错配
      const looksLikeCommandOutput =
        COMMAND_EXIT_CODE_HEAD_RE.test(contentNoHeaders) || COMMAND_BACKGROUND_RE.test(contentNoHeaders);
      if (matchedCall && matchedCall.kind !== 'command') {
        if (looksLikeCommandOutput) {
          const cmdIdx = pendingQueue.findIndex((item) => item.kind === 'command');
          if (cmdIdx >= 0) {
            matchedCall = pendingQueue.splice(cmdIdx, 1)[0];
          } else {
            matchedCall = sessionState.lastCommand
              ? { kind: 'command', ...sessionState.lastCommand }
              : null;
          }
        } else {
          // 非命令工具（如 read_file/grep_search）返回正文，绝不误判为 cmd_fail
          continue;
        }
      }

      if (!matchedCall && looksLikeCommandOutput && sessionState.lastCommand) {
        matchedCall = { kind: 'command', ...sessionState.lastCommand };
      }
      if (!matchedCall || matchedCall.kind !== 'command' || !matchedCall.command) {
        continue;
      }

      const outcome = extractCommandOutcome(entry.content);
      if (outcome.kind === 'background' || outcome.kind === 'neutral') {
        continue;
      }

      if (outcome.kind === 'fail') {
        const cmdTarget = matchedCall.command.slice(0, 240);
        const rawForFingerprint = outcome.multilineText || outcome.cleanText;
        const fingerprint = computeErrorFingerprint(rawForFingerprint);
        if (!fingerprint) continue;
        const normalizedErr = normalizeErrorText(rawForFingerprint);
        const focusedSummary = extractErrorFocusText(rawForFingerprint).replace(/\s+/g, ' ').trim();
        const errorSummary = (focusedSummary || outcome.cleanText).slice(0, 300);

        signals.push({
          uid: computeSignalUid({
            ts: entryTs,
            conversationId,
            signalType: 'cmd_fail',
            target: cmdTarget,
            fingerprint
          }),
          ts: entryTs,
          workspaceHash,
          conversationId,
          signalType: 'cmd_fail',
          target: cmdTarget,
          fingerprint,
          payload: {
            command: matchedCall.command,
            program: matchedCall.program,
            exitCode: outcome.exitCode,
            errorSummary,
            normalizedError: normalizedErr
          }
        });

        failedList.push({
          command: matchedCall.command,
          program: matchedCall.program,
          fingerprint,
          errorSummary,
          ts: entryTs
        });
        while (failedList.length > MAX_RECENT_FAILED_CMDS) {
          failedList.shift();
        }
        continue;
      }

      if (outcome.kind === 'success') {
        // 清理过旧失败记录，仅在合理时间窗口内配对失败与后续同命令修复
        const minTs = entryTs - FAILED_CMD_TTL_MS;
        let matchedIdx = -1;
        for (let i = failedList.length - 1; i >= 0; i -= 1) {
          const item = failedList[i];
          if (!item || item.ts < minTs) continue;
          if (isSameCommandTarget(item.command, matchedCall.command)) {
            matchedIdx = i;
            break;
          }
        }
        if (matchedIdx >= 0) {
          const failedItem = failedList[matchedIdx];
          // 同时移除与该命令/指纹已配对解决的旧失败记录，避免重复产出 pair
          for (let i = failedList.length - 1; i >= 0; i -= 1) {
            if (failedList[i].ts < minTs || isSameCommandTarget(failedList[i].command, matchedCall.command)) {
              failedList.splice(i, 1);
            }
          }
          const pairTarget = `${failedItem.command.slice(0, 100)} | ${failedItem.errorSummary.slice(0, 130)}`;
          signals.push({
            uid: computeSignalUid({
              ts: entryTs,
              conversationId,
              signalType: 'cmd_fail_then_fix',
              target: pairTarget,
              fingerprint: failedItem.fingerprint
            }),
            ts: entryTs,
            workspaceHash,
            conversationId,
            signalType: 'cmd_fail_then_fix',
            target: pairTarget,
            fingerprint: failedItem.fingerprint,
            payload: {
              failedCommand: failedItem.command,
              successCommand: matchedCall.command,
              program: failedItem.program || matchedCall.program,
              errorSummary: failedItem.errorSummary,
              failedTs: failedItem.ts,
              fixedTs: entryTs
            }
          });
        }
      }
    }
  }

  sessionState.pendingToolCalls = pendingQueue.slice(-MAX_PENDING_TOOL_CALLS);
  sessionState.recentFailedCmds = failedList.slice(-MAX_RECENT_FAILED_CMDS);
  sessionState.emittedRepeats = Array.from(emittedSet).slice(-MAX_EDIT_TRACKED_FILES);
  if (workspaceHash && !sessionState.workspaceHash) {
    sessionState.workspaceHash = workspaceHash;
  }

  return signals;
}

/**
 * 增量读取 transcript.jsonl 尾部（对齐 readTranscriptTailEntries，永不整文件读取超大日志）
 */
export function readTranscriptIncrementalChunk(filePath, prevOffset = 0, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  const empty = { entries: [], nextOffset: prevOffset, fileSize: 0 };
  if (!filePath || !existsSync(filePath)) return empty;

  let st;
  try {
    st = statSync(filePath);
  } catch {
    return empty;
  }
  const fileSize = Math.max(0, Number(st.size || 0));
  if (fileSize === 0) return { entries: [], nextOffset: 0, fileSize: 0 };

  let startOffset = Number.isFinite(Number(prevOffset)) && Number(prevOffset) >= 0
    ? Math.trunc(Number(prevOffset))
    : 0;
  if (startOffset > fileSize) {
    startOffset = 0;
  }
  if (fileSize === startOffset) {
    return { entries: [], nextOffset: startOffset, fileSize };
  }

  let jumped = false;
  if (fileSize - startOffset > maxBytes) {
    startOffset = fileSize - maxBytes;
    jumped = true;
  }

  const toRead = fileSize - startOffset;
  let fd = null;
  let buf;
  let bytesRead = 0;
  try {
    fd = openSync(filePath, 'r');
    buf = Buffer.allocUnsafe(toRead);
    bytesRead = readSync(fd, buf, 0, toRead, startOffset);
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
  if (bytesRead <= 0) return { entries: [], nextOffset: startOffset, fileSize };

  let slice = buf.subarray(0, bytesRead);
  let baseOffset = startOffset;
  if (jumped && baseOffset > 0) {
    const firstNl = slice.indexOf(0x0a);
    if (firstNl < 0) {
      return { entries: [], nextOffset: startOffset + bytesRead, fileSize };
    }
    baseOffset += firstNl + 1;
    slice = slice.subarray(firstNl + 1);
  }

  if (slice.length === 0) {
    return { entries: [], nextOffset: baseOffset, fileSize };
  }

  const lastNl = slice.lastIndexOf(0x0a);
  let parseText = '';
  let nextOffset = baseOffset;

  if (lastNl >= 0) {
    parseText = slice.subarray(0, lastNl + 1).toString('utf8');
    nextOffset = baseOffset + lastNl + 1;
    const trailing = slice.subarray(lastNl + 1).toString('utf8').trim();
    if (trailing) {
      try {
        JSON.parse(trailing);
        parseText += (parseText.endsWith('\n') ? '' : '\n') + trailing;
        nextOffset = baseOffset + slice.length;
      } catch {
        // 文件尾半行尚未写完，留待下轮消费
      }
    } else if (baseOffset + slice.length === fileSize) {
      nextOffset = fileSize;
    }
  } else {
    const candidate = slice.toString('utf8').trim();
    if (!candidate) {
      nextOffset = baseOffset + slice.length;
    } else {
      try {
        JSON.parse(candidate);
        parseText = candidate;
        nextOffset = baseOffset + slice.length;
      } catch {
        return { entries: [], nextOffset: startOffset, fileSize };
      }
    }
  }

  const entries = [];
  for (const line of parseText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') entries.push(obj);
    } catch {
      // 损坏 JSON 行 Fail-Open 跳过
    }
  }

  return { entries, nextOffset, fileSize };
}

/**
 * 将单条 events.jsonl 记录分类为 gate_intercept 或 escape_hatch 摩擦信号
 */
export function classifyEventRecord(ev, { convWorkspaceMap = null, fallbackTs = Date.now() } = {}) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;

  const action = String(ev.action ?? '').trim().toLowerCase();
  const rule = String(ev.rule ?? '').trim();
  const eventName = String(ev.event ?? '').trim();
  const reason = String(ev.reason ?? '');
  const target = String(ev.target ?? '');
  const conversationId = String(ev.conversationId ?? '').trim();
  const ts = Number.isFinite(Number(ev.ts)) && Number(ev.ts) > 0 ? Math.trunc(Number(ev.ts)) : fallbackTs;
  const workspaceHash = String(ev.workspaceHash ?? '').trim() ||
    (conversationId && convWorkspaceMap ? (convWorkspaceMap.get(conversationId) || '') : '');
  const eventId = String(ev.id ?? '').trim();

  if (action === 'deny' || action === 'terminate') {
    const sigTarget = (rule || target || eventName || action).slice(0, 240);
    const fingerprint = (rule || action).slice(0, 64);
    const uid = eventId
      ? createHash('sha256').update(`${eventId}|gate_intercept`, 'utf8').digest('hex').slice(0, 24)
      : computeSignalUid({ ts, conversationId, signalType: 'gate_intercept', target: sigTarget, fingerprint });
    return {
      uid,
      ts,
      workspaceHash,
      conversationId,
      signalType: 'gate_intercept',
      target: sigTarget,
      fingerprint,
      payload: {
        eventId,
        event: eventName,
        rule,
        action,
        eventTarget: target,
        reason: reason.slice(0, 300)
      }
    };
  }

  const tagMatch = ESCAPE_TAG_RE.exec(reason) || ESCAPE_TAG_RE.exec(target) || ESCAPE_TAG_RE.exec(rule);
  const isEscapeActionOrRule =
    action === 'escape' ||
    action === 'bypass' ||
    /escape/i.test(rule) ||
    /escape/i.test(eventName);

  if (tagMatch || isEscapeActionOrRule) {
    const rawTag = tagMatch ? tagMatch[1].toLowerCase() : (target || rule || 'escape');
    const sigTarget = rawTag.slice(0, 240);
    const fingerprint = rawTag.replace(/^#/, '').slice(0, 64);
    const uid = eventId
      ? createHash('sha256').update(`${eventId}|escape_hatch`, 'utf8').digest('hex').slice(0, 24)
      : computeSignalUid({ ts, conversationId, signalType: 'escape_hatch', target: sigTarget, fingerprint });
    return {
      uid,
      ts,
      workspaceHash,
      conversationId,
      signalType: 'escape_hatch',
      target: sigTarget,
      fingerprint,
      payload: {
        eventId,
        event: eventName,
        rule,
        action,
        eventTarget: target,
        reason: reason.slice(0, 300)
      }
    };
  }

  return null;
}

function readFirstEventLineId(eventsPath) {
  let fd = null;
  try {
    fd = openSync(eventsPath, 'r');
    const buf = Buffer.allocUnsafe(2048);
    const n = readSync(fd, buf, 0, 2048, 0);
    if (n <= 0) return '';
    const slice = buf.subarray(0, n).toString('utf8');
    const firstNl = slice.indexOf('\n');
    const firstLine = (firstNl >= 0 ? slice.slice(0, firstNl) : slice).trim();
    if (!firstLine) return '';
    const parsed = JSON.parse(firstLine);
    return String(parsed?.id ?? '');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

/**
 * 增量读取 ${PLUGIN_DATA}/events.jsonl 并提取门禁拦截与逃生口事件（自动感知滚动压缩重置游标）
 */
export function collectEventsSignals({ dataDir, state, convWorkspaceMap = null, now = Date.now() }) {
  const eventsPath = getEventsPath(dataDir);
  if (!existsSync(eventsPath)) return { signals: [], changed: false };

  let st;
  try {
    st = statSync(eventsPath);
  } catch {
    return { signals: [], changed: false };
  }
  const fileSize = Math.max(0, Number(st.size || 0));
  if (fileSize === 0) {
    const changed = state.eventsOffset !== 0 || state.eventsHeadId !== '';
    state.eventsOffset = 0;
    state.eventsHeadId = '';
    return { signals: [], changed };
  }

  const headId = readFirstEventLineId(eventsPath);
  let offset = Number.isFinite(Number(state.eventsOffset)) && Number(state.eventsOffset) >= 0
    ? Math.trunc(Number(state.eventsOffset))
    : 0;
  let reset = false;

  if (fileSize < offset || (offset > 0 && state.eventsHeadId && headId && headId !== state.eventsHeadId)) {
    offset = 0;
    reset = true;
  }

  if (fileSize <= offset) {
    if (reset) {
      state.eventsOffset = 0;
      state.eventsHeadId = headId;
      return { signals: [], changed: true };
    }
    return { signals: [], changed: false };
  }

  const signals = [];
  let cursor = offset;
  let fd = null;
  try {
    fd = openSync(eventsPath, 'r');
    while (cursor < fileSize) {
      const toRead = Math.min(fileSize - cursor, MAX_EVENTS_CHUNK_BYTES);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, cursor);
      if (bytesRead <= 0) break;

      const slice = buf.subarray(0, bytesRead);
      const lastNl = slice.lastIndexOf(0x0a);
      let parseText = '';
      let advance = 0;

      if (lastNl >= 0) {
        parseText = slice.subarray(0, lastNl + 1).toString('utf8');
        advance = lastNl + 1;
        const trailing = slice.subarray(lastNl + 1).toString('utf8').trim();
        if (trailing && cursor + bytesRead === fileSize) {
          try {
            JSON.parse(trailing);
            parseText += `\n${trailing}`;
            advance = bytesRead;
          } catch {
            // 尾部半行留待下次
          }
        }
      } else if (cursor + bytesRead === fileSize) {
        const candidate = slice.toString('utf8').trim();
        if (candidate) {
          try {
            JSON.parse(candidate);
            parseText = candidate;
            advance = bytesRead;
          } catch {
            break;
          }
        } else {
          advance = bytesRead;
        }
      } else {
        advance = bytesRead;
      }

      if (advance <= 0) break;
      cursor += advance;

      for (const line of parseText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed);
          const sig = classifyEventRecord(ev, { convWorkspaceMap, fallbackTs: normalizeNowMs(now) });
          if (sig) signals.push(sig);
        } catch {
          // 坏行 Fail-Open 跳过
        }
      }
    }
  } catch {
    return { signals: [], changed: false };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }

  const changed = cursor !== state.eventsOffset || headId !== state.eventsHeadId;
  state.eventsOffset = cursor;
  state.eventsHeadId = headId;
  return { signals, changed };
}

function readCollectorState(statePath) {
  const empty = {
    version: 1,
    updatedAt: 0,
    eventsOffset: 0,
    eventsHeadId: '',
    sessions: {},
    wsBackfillTried: {}
  };
  try {
    const raw = readFileSyncWithRetry(statePath);
    if (raw === null) return empty;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const sessions = {};
    if (parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
      for (const [cid, s] of Object.entries(parsed.sessions)) {
        if (!cid) continue;
        sessions[cid] = sanitizeSessionState(s, cid);
      }
    }
    const wsBackfillTried = {};
    if (parsed.wsBackfillTried && typeof parsed.wsBackfillTried === 'object' && !Array.isArray(parsed.wsBackfillTried)) {
      for (const [cid, ts] of Object.entries(parsed.wsBackfillTried)) {
        const n = Number(ts);
        if (cid && Number.isFinite(n) && n > 0) wsBackfillTried[cid] = Math.trunc(n);
      }
    }
    return {
      version: 1,
      updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Math.trunc(Number(parsed.updatedAt)) : 0,
      eventsOffset: Number.isFinite(Number(parsed.eventsOffset)) && Number(parsed.eventsOffset) >= 0
        ? Math.trunc(Number(parsed.eventsOffset))
        : 0,
      eventsHeadId: typeof parsed.eventsHeadId === 'string' ? parsed.eventsHeadId : '',
      sessions,
      wsBackfillTried
    };
  } catch {
    return empty;
  }
}

function pruneCollectorSessions(sessions, nowMs) {
  const entries = Object.entries(sessions);
  const kept = [];
  for (const [cid, s] of entries) {
    const touch = Math.max(Number(s.lastSeenMs || 0), Number(s.lastMtimeMs || 0));
    if (touch > 0 && nowMs - touch > SESSION_STATE_TTL_MS) continue;
    kept.push([cid, s, touch]);
  }
  if (kept.length > MAX_STORED_SESSIONS) {
    kept.sort((a, b) => b[2] - a[2]);
    kept.length = MAX_STORED_SESSIONS;
  }
  const out = {};
  for (const [cid, s] of kept) {
    out[cid] = s;
  }
  return out;
}

function buildConversationWorkspaceMap(convIds, { appDataDir, workspaceByConversation, summaries = null } = {}) {
  const map = new Map();
  if (workspaceByConversation) {
    const entries = workspaceByConversation instanceof Map
      ? workspaceByConversation.entries()
      : Object.entries(workspaceByConversation);
    for (const [cid, ws] of entries) {
      if (cid && typeof ws === 'string' && ws.trim()) {
        map.set(cid, ws.trim());
      }
    }
  }
  if (!Array.isArray(convIds) || convIds.length === 0) return map;

  try {
    const summaryList = Array.isArray(summaries)
      ? summaries
      : readConversationSummaries({ appDataDir, conversationIds: convIds });
    const byId = new Map();
    for (const s of summaryList) {
      if (s?.conversationId) byId.set(s.conversationId, s);
    }

    const resolveWsPath = (cid, depth = 0) => {
      if (!cid || depth > 4) return '';
      const sum = byId.get(cid);
      if (!sum) return '';
      const wsPath = sum.workspaces?.[0]?.path || '';
      if (wsPath) return wsPath;
      if (sum.parentConversationId) {
        return resolveWsPath(sum.parentConversationId, depth + 1);
      }
      return '';
    };

    for (const cid of convIds) {
      if (map.has(cid)) continue;
      const wsPath = resolveWsPath(cid);
      if (!wsPath) continue;
      try {
        map.set(cid, computeWorkspaceHash(wsPath, { requireExists: false }));
      } catch {
        // 忽略无法映射的工作区路径（如远程 URI）
      }
    }
  } catch {
    // conversation_summaries.db 缺失时 Fail-Open
  }
  return map;
}

function discoverRecentSessionTranscripts({ appDataDir, nowMs, windowMs, maxSessions }) {
  const brainDir = join(getAntigravityRoot(appDataDir), 'brain');
  if (!existsSync(brainDir)) return [];

  const cutoffMs = nowMs - windowMs;
  const candidates = [];
  let dirs = [];
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const convId = dirent.name;
    if (!isSafeConversationId(convId)) continue;
    const transcriptPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) continue;
    try {
      const st = statSync(transcriptPath);
      if (!st.isFile() || st.size <= 0) continue;
      const mtimeMs = Math.trunc(Number(st.mtimeMs || 0));
      if (mtimeMs < cutoffMs) continue;
      candidates.push({ convId, transcriptPath, mtimeMs, size: Number(st.size || 0) });
    } catch {
      // 忽略单会话 stat 异常
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.convId.localeCompare(b.convId));
  return candidates.slice(0, maxSessions);
}

/**
 * 读取 transcript 首条记录（用于识别会话类型，永不整文件读取）：
 * 首行超过读取上限无法完整解析时，退回用原始前缀文本提取 type 与开头内容
 */
function readTranscriptFirstEntry(transcriptPath, maxBytes = TRANSCRIPT_HEAD_BYTES) {
  let fd = null;
  try {
    if (!existsSync(transcriptPath)) return null;
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return null;
    const toRead = Math.min(Number(st.size), maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    fd = openSync(transcriptPath, 'r');
    const n = readSync(fd, buf, 0, toRead, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const nl = text.indexOf('\n');
    const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
    if (!firstLine) return null;
    try {
      const obj = JSON.parse(firstLine);
      if (obj && typeof obj === 'object') return obj;
    } catch {
      // 首行被截断：用前缀文本兜底
    }
    const typeMatch = /"type"\s*:\s*"([A-Z_]+)"/.exec(firstLine);
    const contentIdx = firstLine.indexOf('"content"');
    return {
      type: typeMatch ? typeMatch[1] : '',
      content: contentIdx >= 0 ? firstLine.slice(contentIdx) : firstLine
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function transcriptPathFor(brainDir, convId) {
  return join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
}

/**
 * 判断会话是否为一键语义提炼会话或其子代理（提炼过程自身的尝试不应回流为项目摩擦）
 * 识别依据：会话标题前缀、父会话链、首条用户输入特征串、子代理首条消息的 sender
 */
function isEvolveConversation(convId, ctx, depth = 0) {
  const cid = String(convId || '').trim();
  if (!cid || depth > 3 || !isSafeConversationId(cid)) return false;
  const known = ctx.state.sessions[cid];
  if (known?.evolveChecked) return known.evolveExcluded === true;
  if (ctx.memo.has(cid)) return ctx.memo.get(cid);
  ctx.memo.set(cid, false);

  let result = false;
  const sum = ctx.summaryById.get(cid);
  if (sum && String(sum.title || '').startsWith(EVOLVE_CONVERSATION_TITLE_PREFIX)) {
    result = true;
  } else if (sum?.parentConversationId && isEvolveConversation(sum.parentConversationId, ctx, depth + 1)) {
    result = true;
  } else {
    const first = readTranscriptFirstEntry(transcriptPathFor(ctx.brainDir, cid));
    const firstType = String(first?.type || '').toUpperCase();
    const firstContent = typeof first?.content === 'string' ? first.content : '';
    if (firstType === 'USER_INPUT' && firstContent.includes(EVOLVE_PROMPT_MARKER)) {
      result = true;
    } else if (firstType === 'SYSTEM_MESSAGE') {
      const m = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(firstContent);
      if (m && m[1] !== cid && isEvolveConversation(m[1], ctx, depth + 1)) {
        result = true;
      }
    }
  }
  ctx.memo.set(cid, result);
  return result;
}

function findGitRoot(startPath) {
  let dir = String(startPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  for (let i = 0; dir && i < GIT_ROOT_MAX_DEPTH; i += 1) {
    if (existsSync(join(dir, '.git'))) return dir;
    const idx = dir.lastIndexOf('/');
    if (idx <= 0) break;
    const parent = dir.slice(0, idx);
    if (parent === dir || /^[A-Za-z]:$/.test(parent)) break;
    dir = parent;
  }
  return '';
}

/**
 * 从 transcript 开头的工具调用 cwd / 编辑路径推断会话所属工作区（优先匹配已登记工作区，其次回退 Git 根目录）
 */
function deriveWorkspaceFromTranscript(transcriptPath, knownRoots) {
  const chunk = readTranscriptIncrementalChunk(transcriptPath, 0, BACKFILL_SCAN_BYTES);
  const candidates = [];
  for (const entry of chunk.entries) {
    for (const call of extractToolCallsFromEntry(entry)) {
      if (call.cwd) candidates.push(call.cwd);
      for (const p of call.editPaths) candidates.push(p);
    }
    if (candidates.length >= 40) break;
  }
  for (const raw of candidates) {
    const p = String(raw || '').trim().replace(/\\/g, '/').toLowerCase();
    if (!/^(?:[a-z]:)?\//.test(p)) continue;
    let best = null;
    for (const known of knownRoots) {
      if ((p === known.root || p.startsWith(`${known.root}/`)) && (!best || known.root.length > best.root.length)) {
        best = known;
      }
    }
    if (best) return best.workspaceHash;
  }
  for (const raw of candidates) {
    const p = String(raw || '').trim().replace(/\\/g, '/');
    if (!/^(?:[A-Za-z]:)?\//.test(p) || isAgentScratchPath(p)) continue;
    const gitRoot = findGitRoot(p);
    if (!gitRoot) continue;
    try {
      return computeWorkspaceHash(gitRoot, { requireExists: false });
    } catch {
      // 忽略无法归一化的路径
    }
  }
  return '';
}

/**
 * 为历史上未解析出工作区归属的信号回填 workspace_hash（每个会话失败后 6 小时内不重试）
 */
function backfillMissingWorkspaces({ dataDir, appDataDir, state, nowMs, skipIfLocked }) {
  const tried = state.wsBackfillTried || {};
  state.wsBackfillTried = tried;
  let changed = false;
  for (const [cid, ts] of Object.entries(tried)) {
    if (nowMs - Number(ts || 0) > BACKFILL_TRIED_TTL_MS) {
      delete tried[cid];
      changed = true;
    }
  }

  const missing = listConversationsMissingWorkspace({ dataDir, limit: BACKFILL_LIST_LIMIT });
  const candidates = missing
    .filter((cid) => isSafeConversationId(cid) && !(tried[cid] && nowMs - tried[cid] < BACKFILL_RETRY_MS))
    .slice(0, BACKFILL_BATCH);
  if (candidates.length === 0) return { updated: 0, changed };

  const mapping = buildConversationWorkspaceMap(candidates, { appDataDir });
  const brainDir = join(getAntigravityRoot(appDataDir), 'brain');
  const knownRoots = listRecordedWorkspaceMetas({ dataDir })
    .filter((m) => m.workspaceRoot && m.workspaceHash)
    .map((m) => ({
      root: String(m.workspaceRoot).trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
      workspaceHash: m.workspaceHash
    }));
  for (const cid of candidates) {
    if (!mapping.has(cid)) {
      const ws = deriveWorkspaceFromTranscript(transcriptPathFor(brainDir, cid), knownRoots);
      if (ws) mapping.set(cid, ws);
    }
  }
  const res = backfillSignalWorkspaces(mapping, { dataDir, skipIfLocked, now: nowMs });
  if (res.skipped) {
    // 遇独占锁让步未写库：不记入冷却，下一轮立即重试
    return { updated: 0, changed };
  }
  for (const cid of candidates) {
    tried[cid] = nowMs;
  }
  const entries = Object.entries(tried).sort((a, b) => b[1] - a[1]);
  if (entries.length > MAX_BACKFILL_TRIED) {
    state.wsBackfillTried = Object.fromEntries(entries.slice(0, MAX_BACKFILL_TRIED));
  }
  return { updated: Number(res.updated || 0), changed: true };
}

/**
 * 执行一次确定性摩擦采集：
 * 1. 若存在 CLI 独占锁（skipIfLocked=true），直接跳过
 * 2. 归并 pending-signals.jsonl
 * 3. 扫描近 24h 活跃、最多 20 个会话 transcript 尾部，采集 cmd_fail / cmd_fail_then_fix / repeat_file_edit
 * 4. 增量采集 events.jsonl 中的 gate_intercept / escape_hatch
 * 5. 消化未处理 memory_hit 与 user_correction（#memory-stale）回写 project_memories
 */
export function collectFrictionSignalsOnce({
  dataDir,
  appDataDir,
  now = Date.now(),
  maxSessions = DEFAULT_MAX_SESSIONS,
  windowMs = DEFAULT_WINDOW_MS,
  skipIfLocked = true,
  mergePending = true,
  workspaceByConversation = null,
  resolveStackTags = null
} = {}) {
  const emptyCounts = {
    cmd_fail: 0,
    cmd_fail_then_fix: 0,
    repeat_file_edit: 0,
    gate_intercept: 0,
    escape_hatch: 0
  };
  const baseResult = {
    skipped: false,
    scannedSessions: 0,
    inserted: 0,
    signalsByType: { ...emptyCounts },
    mergedPending: null,
    feedback: null
  };

  try {
    const nowMs = normalizeNowMs(now);
    if (checkExclusiveLockSkip({ dataDir, skipIfLocked, now: nowMs })) {
      return { ...baseResult, skipped: true, reason: 'exclusive_lock' };
    }

    let mergedPending = { skipped: false, inserted: 0, truncated: false };
    if (mergePending) {
      mergedPending = mergePendingSignalsFile({ dataDir, now: nowMs, skipIfLocked });
      if (mergedPending.skipped) {
        return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
      }
    }

    const safeMaxSessions = Number.isFinite(Number(maxSessions)) && Number(maxSessions) > 0
      ? Math.trunc(Number(maxSessions))
      : DEFAULT_MAX_SESSIONS;
    const safeWindowMs = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
      ? Number(windowMs)
      : DEFAULT_WINDOW_MS;

    const statePath = getFrictionCollectorStatePath(dataDir);
    const state = readCollectorState(statePath);
    let stateDirty = false;

    const sessions = discoverRecentSessionTranscripts({
      appDataDir,
      nowMs,
      windowMs: safeWindowMs,
      maxSessions: safeMaxSessions
    });

    const convIds = sessions.map((s) => s.convId);
    let summaries = [];
    try {
      summaries = convIds.length > 0 ? readConversationSummaries({ appDataDir, conversationIds: convIds }) : [];
    } catch {
      summaries = [];
    }
    const convWorkspaceMap = buildConversationWorkspaceMap(convIds, {
      appDataDir,
      workspaceByConversation,
      summaries
    });
    const evolveCtx = {
      state,
      memo: new Map(),
      summaryById: new Map(summaries.filter((s) => s?.conversationId).map((s) => [s.conversationId, s])),
      brainDir: join(getAntigravityRoot(appDataDir), 'brain')
    };

    const collectedSignals = [];
    let scannedSessions = 0;

    for (const item of sessions) {
      const prev = state.sessions[item.convId] || createEmptySessionState(item.convId);
      const wsHash = convWorkspaceMap.get(item.convId) || prev.workspaceHash || '';

      if (item.size === prev.offset && item.mtimeMs === prev.lastMtimeMs) {
        continue;
      }

      if (!prev.evolveChecked) {
        prev.evolveExcluded = isEvolveConversation(item.convId, evolveCtx);
        prev.evolveChecked = true;
        stateDirty = true;
      }
      if (prev.evolveExcluded) {
        // 提炼会话自身产生的尝试不计入项目摩擦，仅推进游标
        prev.offset = item.size;
        prev.lastMtimeMs = item.mtimeMs;
        prev.lastSeenMs = nowMs;
        state.sessions[item.convId] = prev;
        stateDirty = true;
        continue;
      }

      const chunk = readTranscriptIncrementalChunk(item.transcriptPath, prev.offset);
      if (chunk.nextOffset !== prev.offset || item.mtimeMs !== prev.lastMtimeMs) {
        stateDirty = true;
      }

      prev.offset = chunk.nextOffset;
      prev.lastMtimeMs = item.mtimeMs;
      prev.lastSeenMs = nowMs;
      if (wsHash) prev.workspaceHash = wsHash;

      if (chunk.entries.length > 0) {
        scannedSessions += 1;
        const extracted = extractTranscriptFrictionSignals(chunk.entries, prev, {
          conversationId: item.convId,
          workspaceHash: wsHash,
          now: nowMs
        });
        collectedSignals.push(...extracted);
      }

      state.sessions[item.convId] = prev;
    }

    const eventsRes = collectEventsSignals({
      dataDir,
      state,
      convWorkspaceMap,
      now: nowMs
    });
    if (eventsRes.changed) stateDirty = true;
    collectedSignals.push(...eventsRes.signals.filter((sig) => {
      const cid = String(sig?.conversationId || '').trim();
      if (!cid) return true;
      const known = state.sessions[cid];
      if (known?.evolveChecked) return known.evolveExcluded !== true;
      // 未进入本轮会话窗口的会话按标题/父会话链/transcript 开头补查，结果仅缓存在本轮 memo
      return !isEvolveConversation(cid, evolveCtx);
    }));

    let inserted = 0;
    if (collectedSignals.length > 0) {
      const insertRes = insertFrictionSignals(collectedSignals, {
        dataDir,
        skipIfLocked,
        now: nowMs
      });
      if (insertRes.skipped) {
        return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
      }
      if (insertRes.ok === false) {
        return { ...baseResult, ok: false, reason: insertRes.error || 'insert_failed', mergedPending };
      }
      inserted = Number(insertRes.inserted || 0);
      for (const sig of collectedSignals) {
        if (Object.prototype.hasOwnProperty.call(baseResult.signalsByType, sig.signalType)) {
          baseResult.signalsByType[sig.signalType] += 1;
        }
      }
    }

    const feedback = consumeMemoryFeedbackSignals({
      dataDir,
      now: nowMs,
      skipIfLocked,
      resolveStackTags
    });
    if (feedback.skipped) {
      return { ...baseResult, skipped: true, reason: 'exclusive_lock', mergedPending };
    }

    let backfill = { updated: 0, changed: false };
    try {
      backfill = backfillMissingWorkspaces({ dataDir, appDataDir, state, nowMs, skipIfLocked });
    } catch {
      backfill = { updated: 0, changed: false };
    }
    if (backfill.changed) stateDirty = true;

    if (stateDirty) {
      state.updatedAt = nowMs;
      state.sessions = pruneCollectorSessions(state.sessions, nowMs);
      atomicWriteFileSync(statePath, JSON.stringify(state) + '\n');
    }

    return {
      skipped: false,
      scannedSessions,
      inserted,
      signalsByType: baseResult.signalsByType,
      mergedPending,
      feedback,
      backfilledWorkspaceSignals: backfill.updated
    };
  } catch {
    return baseResult;
  }
}
