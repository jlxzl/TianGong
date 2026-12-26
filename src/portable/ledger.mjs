/**
 * 天工跨宿主轻量会话轨迹账本（Session Trail Ledger）
 * - 通过 PostToolUse 毫秒级记账 + Git 变更交叉校准，彻底摆脱 AG 私有 SQLite 与 transcript 格式依赖
 * - 原子写入 + 文件锁防并发丢更新；自动清理 7 天前过期会话文件；全链路 Fail-Open
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from '../core/atomic-fs.mjs';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { isFrontendUiPath } from '../modules/quota-guard/helpers.mjs';
import {
  classifyShellCommand,
  isExplicitProjectT3Command,
  isSubstantiveCodePath
} from '../modules/quota-guard/live-verification-guard.mjs';
import { resolveGuardDataDir } from './guard-settings.mjs';

const LEDGER_VERSION = 1;
const MAX_WRITES = 200;
const MAX_REVIEWS = 40;
const MAX_VERIFICATIONS = 80;
const MAX_PROMPT_CHARS = 8192;
const LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 3000;

const DIRECT_FILE_WRITE_TOOLS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'write_to_file',
  'patch_file',
  'replace_file_content',
  'multi_replace_file_content'
]);

const BATCH_EDIT_TOOLS = new Set([
  'apply_edits',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const DIRECT_FILE_READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file'
]);

const SUBAGENT_TOOLS = new Set([
  'agent',
  'task',
  'spawn_agent',
  'invoke_subagent'
]);

const REVIEW_ROLE_RE = /(?:review|audit|blind[-_ ]?review|审查|盲审|复核|审计)/i;
const REVIEW_PROMPT_RE = /(?:审查|盲审|复核|代码审查|只读审查|review|audit|code\s+review|git\s+diff|defect|finding|review-checklist)/i;
const READONLY_DENY_WRITE_RE = /(?:只读|严禁修改|不要修改|不修改文件|do\s+not\s+modify|read[- ]?only|inspect\s+only)/i;
const WRITE_INTENT_IN_SUBAGENT_RE = /(?:请帮我(?:改|写|修|实现|重构)|edit\s+the\s+files?|implement\s+the\s+feature|apply\s+fix(?:es)?)/i;

const BROWSER_LIVE_TOOL_RE = /(?:^mcp__.*playwright|^mcp__.*browser|^browser(?:_|$)|^computer_use$|^unified_computer_use$)/i;
const BROWSER_TEARDOWN_ONLY_RE = /(?:close|install|uninstall|resize|clear|reset|list_tabs|select_tab)$/i;
const STATIC_AUDIT_CLI_RE = /(?:^|[\s"'/\\])(?:ui-audit-cli|hygiene-audit-cli|verification-cli)\.mjs(?:$|[\s"'])/i;
const SHELL_TOOLS = new Set(['bash', 'shell', 'shell_command', 'exec_command', 'run_command']);

function normalizePosixPath(p) {
  return String(p || '').trim().replace(/\\/g, '/');
}

function resolveMaybeRelative(rawPath, cwd) {
  const clean = String(rawPath || '').trim().replace(/^['"]|['"]$/g, '');
  if (!clean) return '';
  if (isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean)) {
    return normalizePosixPath(resolve(clean));
  }
  if (cwd) {
    return normalizePosixPath(resolve(cwd, clean));
  }
  return normalizePosixPath(clean);
}

function toPathKey(p) {
  const norm = normalizePosixPath(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * 若目标路径位于当前工作区内，返回工作区相对路径用于代码/前端分类，避免父级临时目录或测试目录名误伤分类判定
 */
export function toClassifiablePath(filePath, cwd) {
  const norm = normalizePosixPath(filePath);
  if (!norm || !cwd) return norm;
  try {
    const rel = normalizePosixPath(relative(resolve(cwd), resolve(filePath)));
    if (rel && !rel.startsWith('../') && rel !== '..' && !isAbsolute(rel)) {
      return rel;
    }
  } catch {
    // Fail-Open 回退原路径
  }
  return norm;
}

function countLines(text) {
  const s = String(text || '');
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

function getSessionsDir(options = {}) {
  return join(resolveGuardDataDir(options), 'sessions');
}

export function getLedgerFilePath(host, sessionId, options = {}) {
  const cleanHost = String(host || 'generic').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'generic';
  const sid = String(sessionId || 'default').trim() || 'default';
  const hash = createHash('sha256').update(`${cleanHost}::${sid}`).digest('hex').slice(0, 20);
  return join(getSessionsDir(options), `${cleanHost}-${hash}.json`);
}

function createEmptyLedger(host, sessionId, cwd, now) {
  return {
    version: LEDGER_VERSION,
    host: String(host || 'generic'),
    sessionId: String(sessionId || 'default'),
    cwd: cwd ? normalizePosixPath(cwd) : '',
    createdAt: now,
    updatedAt: now,
    turnSeq: 0,
    lastUserPrompt: '',
    writeEpoch: 0,
    lastSubstantiveWriteAt: 0,
    lastSubstantiveWriteTurnSeq: 0,
    lastCommitAt: 0,
    lastReadOnlyReviewAt: 0,
    lastLiveVerifyAt: 0,
    lastSecondaryVerifyAt: 0,
    lastBuildOrUnitAt: 0,
    writes: [],
    frontendReads: [],
    reviews: [],
    verifications: [],
    notified: {}
  };
}

function maybePruneStaleLedgers(sessionsDir, now) {
  try {
    const markerPath = join(sessionsDir, '.last-prune');
    if (existsSync(markerPath)) {
      const st = statSync(markerPath);
      if (now - st.mtimeMs < PRUNE_INTERVAL_MS) return;
    }
    atomicWriteFileSync(markerPath, String(now));
    for (const name of readdirSync(sessionsDir)) {
      if (!name.endsWith('.json')) continue;
      const full = join(sessionsDir, name);
      try {
        const st = statSync(full);
        if (st.isFile() && now - st.mtimeMs > LEDGER_TTL_MS) {
          unlinkSync(full);
        }
      } catch {
        // 忽略单文件清理异常
      }
    }
  } catch {
    // Fail-Open
  }
}

export function readSessionLedger(host, sessionId, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const filePath = getLedgerFilePath(host, sessionId, options);
  let raw = null;
  try {
    raw = readFileSyncWithRetry(filePath, { encoding: 'utf8', maxRetries: 5 });
  } catch (err) {
    if (options.throwOnTransientError) throw err;
    return createEmptyLedger(host, sessionId, options.cwd || '', now);
  }
  if (raw === null) {
    return createEmptyLedger(host, sessionId, options.cwd || '', now);
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object') {
      return createEmptyLedger(host, sessionId, options.cwd || '', now);
    }
    return {
      ...createEmptyLedger(host, sessionId, options.cwd || '', now),
      ...parsed,
      writes: Array.isArray(parsed.writes) ? parsed.writes : [],
      frontendReads: Array.isArray(parsed.frontendReads) ? parsed.frontendReads : [],
      reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
      verifications: Array.isArray(parsed.verifications) ? parsed.verifications : [],
      notified: parsed.notified && typeof parsed.notified === 'object' ? parsed.notified : {}
    };
  } catch {
    return createEmptyLedger(host, sessionId, options.cwd || '', now);
  }
}

export function updateSessionLedger(host, sessionId, mutator, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const sessionsDir = getSessionsDir(options);
  const filePath = getLedgerFilePath(host, sessionId, options);
  try {
    mkdirSync(sessionsDir, { recursive: true });
    maybePruneStaleLedgers(sessionsDir, now);
    return withFileLockSync(`${filePath}.lock`, () => {
      const ledger = readSessionLedger(host, sessionId, { ...options, now, throwOnTransientError: true });
      if (options.cwd) ledger.cwd = normalizePosixPath(options.cwd);
      const changed = mutator(ledger, now);
      if (changed === false) return ledger;
      ledger.updatedAt = now;
      if (ledger.writes.length > MAX_WRITES) {
        ledger.writes = ledger.writes.slice(-MAX_WRITES);
      }
      if (ledger.frontendReads.length > 60) {
        ledger.frontendReads = ledger.frontendReads.slice(-60);
      }
      if (ledger.reviews.length > MAX_REVIEWS) {
        ledger.reviews = ledger.reviews.slice(-MAX_REVIEWS);
      }
      if (ledger.verifications.length > MAX_VERIFICATIONS) {
        ledger.verifications = ledger.verifications.slice(-MAX_VERIFICATIONS);
      }
      atomicWriteFileSync(filePath, JSON.stringify(ledger, null, 2));
      return ledger;
    }, { timeoutMs: 2500 });
  } catch {
    return readSessionLedger(host, sessionId, { ...options, now });
  }
}

/**
 * 解析 apply_patch 补丁正文与返回输出，提取涉及的文件路径与估算变更行数
 */
export function parseApplyPatchTargets(patchText, responseText, cwd) {
  const map = new Map();
  const text = String(patchText || '');
  let currentPath = '';

  const touch = (rawPath, deltaLines = 0) => {
    const abs = resolveMaybeRelative(rawPath, cwd);
    if (!abs) return '';
    const key = toPathKey(abs);
    const cur = map.get(key) || { path: abs, estimatedLines: 0 };
    cur.estimatedLines += deltaLines;
    map.set(key, cur);
    return key;
  };

  for (const line of text.split(/\r?\n/)) {
    const headerMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/.exec(line);
    if (headerMatch) {
      currentPath = headerMatch[1].trim();
      touch(currentPath, 0);
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/.exec(line);
    if (moveMatch) {
      currentPath = moveMatch[1].trim();
      touch(currentPath, 0);
      continue;
    }
    if (currentPath && (line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---')) {
      touch(currentPath, 1);
    }
  }

  // 兜底解析 Codex tool_response 中的 "Success. Updated the following files:\nA|M|D <path>"
  if (map.size === 0 && typeof responseText === 'string' && responseText) {
    const lines = responseText.split(/\r?\n/);
    let inList = false;
    for (const line of lines) {
      if (/Updated the following files:/i.test(line)) {
        inList = true;
        continue;
      }
      if (inList) {
        const m = /^\s*[AMDR]\s+(.+)$/.exec(line);
        if (m) {
          touch(m[1].trim(), 1);
        } else if (line.trim()) {
          inList = false;
        }
      }
    }
  }

  return Array.from(map.values()).map((item) => ({
    path: item.path,
    estimatedLines: Math.max(1, item.estimatedLines)
  }));
}

/**
 * 从 PostToolUse 载荷中提取本次写入的文件目标与估算变更行数（兼容 Claude 与 Codex）
 */
export function extractWriteTargetsFromTool(toolName, toolInput, toolResponse, cwd) {
  const lower = String(toolName || '').trim().toLowerCase();
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const out = [];

  if (lower === 'apply_patch') {
    const patchText = String(input.command ?? input.patch ?? input.input ?? (typeof toolInput === 'string' ? toolInput : ''));
    const respText = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse || '');
    return parseApplyPatchTargets(patchText, respText, cwd);
  }

  if (DIRECT_FILE_WRITE_TOOLS.has(lower)) {
    const rawPath = input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.TargetFile ?? input.notebook_path;
    const abs = resolveMaybeRelative(rawPath, cwd);
    if (abs) {
      let lines = 0;
      if (Array.isArray(input.edits)) {
        for (const ed of input.edits) {
          lines += Math.max(countLines(ed?.new_string ?? ed?.replacement), countLines(ed?.old_string ?? ed?.target));
        }
      } else if (input.new_string !== undefined || input.old_string !== undefined) {
        lines = Math.max(countLines(input.new_string), countLines(input.old_string));
      } else if (input.Replacement !== undefined || input.Target !== undefined) {
        lines = Math.max(countLines(input.Replacement), countLines(input.Target));
      } else if (input.content !== undefined || input.Content !== undefined || input.new_source !== undefined) {
        lines = countLines(input.content ?? input.Content ?? input.new_source);
      }
      out.push({ path: abs, estimatedLines: Math.max(1, lines) });
    }
    return out;
  }

  if (BATCH_EDIT_TOOLS.has(lower)) {
    if (input.dryRun) return [];
    const baseCwd = input.cwd || cwd;
    if (Array.isArray(input.edits)) {
      for (const item of input.edits) {
        const abs = resolveMaybeRelative(item?.path ?? item?.Path ?? item?.filePath, baseCwd);
        if (!abs) continue;
        let lines = 0;
        if (typeof item.create === 'string') {
          lines = countLines(item.create);
        } else if (Array.isArray(item.hunks)) {
          for (const h of item.hunks) {
            lines += Math.max(countLines(h?.replacement), countLines(h?.target));
          }
        }
        out.push({ path: abs, estimatedLines: Math.max(1, lines) });
      }
    }
    return out;
  }

  return out;
}

/**
 * 提取只读前端文件访问路径（用于 UI Craft 补唤醒）
 */
export function extractFrontendReadPathsFromTool(toolName, toolInput, cwd) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (!DIRECT_FILE_READ_TOOLS.has(lower)) return [];
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const rawPath = input.file_path ?? input.filePath ?? input.path ?? input.Path;
  const abs = resolveMaybeRelative(rawPath, cwd);
  return abs && isFrontendUiPath(toClassifiablePath(abs, cwd)) ? [abs] : [];
}

function extractResponseTextForFailureCheck(toolResponse) {
  if (typeof toolResponse === 'string') return toolResponse;
  if (!toolResponse || typeof toolResponse !== 'object') return '';
  const candidates = [];
  for (const key of ['message', 'text', 'output', 'stdout', 'content', 'stderr']) {
    const val = toolResponse[key];
    if (typeof val === 'string' && val.trim()) {
      candidates.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
        else if (item && typeof item.text === 'string' && item.text.trim()) candidates.push(item.text.trim());
      }
    }
  }
  return candidates.length > 0 ? candidates.join('\n') : JSON.stringify(toolResponse);
}

/**
 * 统一判定工具返回值是否表示失败/非 0 退出/中止（防止失败的审查或验证被误记为通过，亦不误杀正常通过报告）
 */
export function isToolResponseFailure(toolResponse, { isShell = false } = {}) {
  if (toolResponse && typeof toolResponse === 'object') {
    if (toolResponse.is_error === true || toolResponse.isError === true) return true;
    if (toolResponse.ok === false || toolResponse.success === false) return true;
    if (toolResponse.error && (typeof toolResponse.error !== 'string' || toolResponse.error.trim())) {
      return true;
    }
    const status = String(toolResponse.status || '').toLowerCase();
    if (status === 'error' || status === 'failed' || status === 'aborted' || status === 'cancelled') {
      return true;
    }
    const exitCode = toolResponse.exitCode ?? toolResponse.exit_code;
    if ((typeof exitCode === 'number' || (typeof exitCode === 'string' && exitCode.trim() !== '')) && Number.isFinite(Number(exitCode))) {
      return Number(exitCode) !== 0;
    }
    const httpStatus = toolResponse.statusCode;
    if ((typeof httpStatus === 'number' || (typeof httpStatus === 'string' && httpStatus.trim() !== '')) && Number.isFinite(Number(httpStatus))) {
      if (Number(httpStatus) >= 400) return true;
    }
  }

  const trimmed = extractResponseTextForFailureCheck(toolResponse).trim();
  if (!trimmed) return false;

  if (isShell) {
    const exitMatch = /(?:^|\r?\n)\s*(?:exit\s*code|exit_code|command\s+exited\s+with\s+code|return\s*code)\s*[:=\s]+([1-9]\d*)\b/i.exec(trimmed);
    if (exitMatch) return true;
  }

  if (/(?:^|\r?\n)\s*(?:error|failed|aborted|cancelled|exception|command\s+blocked)\s*[:!]/i.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * 判定工具调用是否为合格的「独立只读代码审查」证据
 */
export function detectReadOnlyReviewSignal(toolName, toolInput, toolResponse) {
  const lower = String(toolName || '').trim().toLowerCase();
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const isShell = SHELL_TOOLS.has(lower);

  if (isToolResponseFailure(toolResponse, { isShell })) return null;

  if (SUBAGENT_TOOLS.has(lower)) {
    const subType = String(input.subagent_type ?? input.subagentType ?? input.TypeName ?? input.typeName ?? input.agent_type ?? input.role ?? input.Role ?? input.skill ?? '').trim();
    const desc = String(input.description ?? input.name ?? input.nickname ?? '').trim();
    const prompt = String(input.prompt ?? input.Prompt ?? input.message ?? input.instructions ?? '').trim();
    const combinedRole = `${subType} ${desc}`;

    const isExplicitReviewer = /tiangong-reviewer|review-agent|code-reviewer|reviewer|auditor/i.test(combinedRole) ||
      /\breview-agent\b/i.test(prompt);
    const isReadOnlyType = /^(?:explore|research|tiangong-reviewer|review-agent|code-reviewer)$/i.test(subType) ||
      Boolean(input.read_only === true || input.readOnly === true || input.sandbox === 'read-only');
    const hasReviewIntent = REVIEW_ROLE_RE.test(combinedRole) || REVIEW_PROMPT_RE.test(prompt);
    const seemsWriteTask = !isExplicitReviewer && !READONLY_DENY_WRITE_RE.test(prompt) && WRITE_INTENT_IN_SUBAGENT_RE.test(prompt);

    if ((isExplicitReviewer || (isReadOnlyType && hasReviewIntent) || (hasReviewIntent && READONLY_DENY_WRITE_RE.test(prompt))) && !seemsWriteTask) {
      return {
        tool: toolName,
        summary: redactCredentialText(`${subType || lower}${desc ? `:${desc}` : ''}`).slice(0, 80)
      };
    }
    return null;
  }

  // Codex / Claude 若通过 Bash 直接调用 `codex review`（非交互只读审查）也视作独立审查信号
  if (SHELL_TOOLS.has(lower)) {
    const cmd = String(input.command ?? input.CommandLine ?? input.cmd ?? '').trim();
    if (/(?:^|[;&|]\s*)(?:["']?[^"'\s]*codex(?:\.exe)?["']?\s+(?:exec\s+)?review\b)/i.test(cmd)) {
      return { tool: toolName, summary: 'codex review' };
    }
  }

  return null;
}

/**
 * 判定工具调用的实机验证等级：'live' | 'secondary' | 'build_or_unit' | null
 */
export function detectVerificationSignal(toolName, toolInput, toolResponse, options = null) {
  const lower = String(toolName || '').trim().toLowerCase();
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const isShell = SHELL_TOOLS.has(lower);

  if (isToolResponseFailure(toolResponse, { isShell })) return null;

  if (BROWSER_LIVE_TOOL_RE.test(lower)) {
    if (BROWSER_TEARDOWN_ONLY_RE.test(lower)) return null;
    // 浏览器页面导航/交互/截图检查属于真实入口实机验证
    return { kind: 'live', label: lower.slice(0, 60) };
  }

  if (SHELL_TOOLS.has(lower)) {
    const cmd = String(input.command ?? input.CommandLine ?? input.cmd ?? '').trim();
    if (!cmd) return null;
    // 天工静态审计/选测 CLI 默认属于静态检查，绝不误计为真实业务入口实机验证；
    // 若当前项目自身在 test-tiers.json 的 t3.entryPoints 中显式声明其为实机入口（如本仓库自举开发），交由 classifyShellCommand 按 t3 契约判定。
    const matchesProjectT3 = Boolean(
      options?.t3EntryPoints?.length > 0 && isExplicitProjectT3Command(cmd, options.t3EntryPoints)
    );
    if (STATIC_AUDIT_CLI_RE.test(cmd) && !matchesProjectT3) {
      const compact = redactCredentialText(cmd.replace(/\s+/g, ' ').trim()).slice(0, 80);
      return { kind: 'build_or_unit', label: compact };
    }
    const kind = classifyShellCommand(cmd, 0, false, options);
    if (kind === 'live' || kind === 'secondary' || kind === 'build_or_unit') {
      const compact = redactCredentialText(cmd.replace(/\s+/g, ' ').trim()).slice(0, 80);
      return { kind, label: compact };
    }
  }

  return null;
}

export function isShellToolName(toolName) {
  return SHELL_TOOLS.has(String(toolName || '').trim().toLowerCase());
}

/**
 * 采集工作区 Git 实质源码变动指标（作为账本的精准行数校准与 shell 修改兜底）
 */
export function collectGitSubstantiveMetrics(cwd) {
  const result = {
    isGitRepo: false,
    repoRoot: '',
    substantiveFiles: [],
    frontendFiles: [],
    hygieneCandidateFiles: [],
    fileLineCounts: {},
    totalSubstantiveLines: 0
  };
  if (!cwd || !existsSync(cwd)) return result;

  try {
    const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (!top) return result;
    result.isGitRepo = true;
    result.repoRoot = normalizePosixPath(resolve(top));

    const fileLines = new Map();
    const recordFile = (relPath, lines = 0) => {
      const cleanRel = normalizePosixPath(relPath).replace(/^"+|"+$/g, '');
      if (!cleanRel) return;
      const abs = normalizePosixPath(resolve(top, cleanRel));
      const key = toPathKey(abs);
      const cur = fileLines.get(key) || { abs, rel: cleanRel, lines: 0 };
      cur.lines += lines;
      fileLines.set(key, cur);
    };

    const parseNumstat = (args) => {
      try {
        const out = execFileSync('git', ['-c', 'core.quotepath=false', '-C', top, ...args], {
          encoding: 'utf8',
          timeout: GIT_TIMEOUT_MS,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore']
        });
        for (const line of out.split(/\r?\n/)) {
          const parts = line.split('\t');
          if (parts.length < 3) continue;
          const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
          const deleted = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
          const relPath = parts.slice(2).join('\t').trim();
          recordFile(relPath, added + deleted);
        }
      } catch {
        // 新建无 HEAD 仓库可能失败，忽略并走 --cached / status 兜底
      }
    };

    parseNumstat(['diff', '--numstat', '--no-renames', '--']);
    parseNumstat(['diff', '--cached', '--numstat', '--no-renames', '--']);

    // 补录未跟踪新增文件
    try {
      const statusOut = execFileSync('git', ['-c', 'core.quotepath=false', '-C', top, 'status', '--porcelain', '-uall'], {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      for (const line of statusOut.split(/\r?\n/)) {
        if (!line || line.length < 4) continue;
        const code = line.slice(0, 2);
        let rel = line.slice(3).trim();
        if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
        rel = rel.replace(/^"+|"+$/g, '');
        if (!rel) continue;
        if (code === '??') {
          const abs = resolve(top, rel);
          let lines = 1;
          try {
            const st = statSync(abs);
            if (st.isFile() && st.size <= 512 * 1024) {
              lines = countLines(readFileSync(abs, 'utf8'));
            }
          } catch {
            // 忽略读取异常
          }
          recordFile(rel, lines);
        } else {
          recordFile(rel, 0);
        }
      }
    } catch {
      // Fail-Open
    }

    const HYGIENE_EXT_RE = /(?:\.(?:md|json|ps1|ya?ml|toml|env|sh)$|(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$)/i;
    for (const item of fileLines.values()) {
      result.fileLineCounts[toPathKey(item.abs)] = item.lines;
      if (isSubstantiveCodePath(item.rel)) {
        result.substantiveFiles.push(item.abs);
        result.totalSubstantiveLines += item.lines;
      }
      if (isFrontendUiPath(item.rel)) {
        result.frontendFiles.push(item.abs);
      }
      if (HYGIENE_EXT_RE.test(item.rel)) {
        result.hygieneCandidateFiles.push(item.abs);
      }
    }
  } catch {
    // 非 Git 仓库或 git 不可用时静默回退到纯账本统计
  }

  return result;
}
