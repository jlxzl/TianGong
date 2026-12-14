/**
 * DSH 主动演进驱动（H01 采集 / H04 调度 / H05 落库 / H06 收件箱）。
 *
 * 职责边界：
 * - 素材来源只有 DSH 会话：`ctx.sessionQuery.listSessions()` 与 `ctx.sessionQuery.readSession(id)`。
 *   不读 Antigravity 数据库，不启动外部进程，不调用 AG 的 agentapi / language_server。
 * - 判定交给 `evolution-gates.mjs`；扫描、提案生成与收件箱写入全部复用 `src/core` 共享实现。
 * - 认领复用 `evolution-store` 的独占写锁（与 `evolution-cli` 同一把），不另造一套认领。
 *
 * 已实现：摩擦信号采集（命令失败、失败后修复、用户纠正、收尾降级、重复文件编辑）、
 * 只读扫描、确定性挖掘（黄金命令对与门禁校准提案）、收件箱写入、幂等的同窗复用、状态汇总与定时检查。
 * 未实现：需要模型回合的语义提炼（`ctx.agents.create`）与余额来源接线（`ctx.deepseekAccount.getBalance`），
 * 两者都在 `UNSUPPORTED_CAPABILITIES` 与 `getEvolutionStatus` 的 `unsupported` 中显式列出，不写死数据。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { EVOLVE_CONVERSATION_TITLE_PREFIX } from '../../core/evolution-contract.mjs';
import { runDeterministicMining } from '../../core/evolution-engine.mjs';
import { classifyDegradeReason, classifyDegradeText, detectCorrections } from '../../core/evolution-feedback.mjs';
import { readEvolutionPolicy } from '../../core/evolution-policy.mjs';
import { scanGlobalEvolution, scanWorkspaceEvolution } from '../../core/evolution-scan.mjs';
import {
  acquireExclusiveLock,
  getEvolutionDbPath,
  getEvolutionSummary,
  insertFrictionSignals,
  listInboxProposals,
  openEvolutionDb,
  releaseExclusiveLock,
  writeEvolutionMeta
} from '../../core/evolution-store.mjs';
import { failedTestFile } from '../../core/evolution-test-failure.mjs';
import { canonicalEditFileKey, isSameCommandTarget } from '../../core/friction-collector.mjs';
import { computeSignalUid } from '../../core/friction-log.mjs';
import {
  classifyErrorCategory,
  computeErrorFingerprint,
  extractErrorFocusText,
  isNoiseErrorCategory,
  normalizeErrorText
} from '../../core/error-fingerprint.mjs';
import { extractCommandProgram } from '../../core/insights-contract.mjs';
import { redactCredentialText, redactSensitiveText } from '../../core/privacy-redact.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../../core/workspace-key.mjs';
import {
  DEFAULT_EVIDENCE_THRESHOLD,
  EVOLUTION_INTERVAL_MS,
  GATE_REASONS,
  MAX_CONCURRENT_RUNS,
  PROJECT_WINDOW_MS,
  WEEK_MS,
  describeGateReasons,
  evaluateDshEvolutionGates,
  readEvolutionSwitches
} from './evolution-gates.mjs';

const DAY_MS = 86_400_000;
const DEFAULT_SINCE_DAYS = 7;
const DEFAULT_MAX_SESSIONS = 20;
const MAX_SESSIONS_LIMIT = 100;
const MAX_EVENTS_PER_SESSION = 20000;
const DEFAULT_MAX_SIGNALS = 400;
const FAILED_TTL_MS = 2 * 3_600_000;
const MAX_RECENT_FAILED = 16;
const REPEAT_EDIT_THRESHOLD = 4;
const MAX_TRACKED_EDITS = 120;
const MAX_QUOTE_CHARS = 300;
const LAST_RUN_KEY = 'dsh_evolution_last_run';
const MAX_INBOX_LIST = 50;
const MAX_CLUSTER_SUMMARY = 10;
/** 确定性挖掘的最小证据量（同一指纹 >=3 次且跨 >=2 会话），自动门槛按同一数量级收敛。 */
const DETERMINISTIC_EVIDENCE_FLOOR = 3;

/** AG 采集器认过的命令工具名。DSH 的 shell 工具是 pwsh / bash / shell，前两批已在上列。 */
const COMMAND_TOOLS = new Set(['run_command', 'execute_command', 'bash', 'pwsh', 'shell', 'cmd', 'powershell']);
/** 文件写入类工具：只用于统计同一文件反复编辑。 */
const EDIT_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'edit_file', 'write_file', 'write_to_file', 'patch_file',
  'replace_file_content', 'multi_replace_file_content', 'multi_edit'
]);

/** 本批明确未实现的能力，随状态一并返回，避免把缺口藏进日志。 */
export const UNSUPPORTED_CAPABILITIES = Object.freeze([
  Object.freeze({
    capability: 'semantic_evolve_round',
    reason: '语义提炼需要 DSH agent 回合（ctx.agents.create 加提炼工作区导出与报告导入），本批未接线；' +
      '收件箱只收确定性挖掘与手动提案，不伪造模型结论'
  }),
  Object.freeze({
    capability: 'balance_source',
    reason: 'DSH 没有已接线的余额来源（ctx.deepseekAccount.getBalance 需要已登录客户端元数据），' +
      '自动提炼因此按「余额不可知」暂停，手动入口保留'
  })
]);

const RUNTIME_STATE = new WeakMap();

function stateOf(runtime) {
  let state = RUNTIME_STATE.get(runtime);
  if (!state) {
    state = { running: false, timer: null, timerMs: 0, error: '', startedAt: 0 };
    RUNTIME_STATE.set(runtime, state);
  }
  return state;
}

function normaliseNow(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

/** 错误文案统一脱敏并截断（状态接口会把原因返回客户端）。 */
function errorText(error) {
  const raw = String(error && error.message ? error.message : error || '未知错误');
  try {
    return redactSensitiveText(redactCredentialText(raw), {}).slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

function dataDirOf(runtime) {
  const dir = runtime?.host?.dataDir;
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('宿主数据目录不可用');
  return dir;
}

function quoteOf(text) {
  const safe = redactCredentialText(String(text || '')).replace(/\s+/g, ' ').trim();
  const chars = Array.from(safe);
  return chars.length > MAX_QUOTE_CHARS ? `${chars.slice(0, MAX_QUOTE_CHARS).join('')}…` : chars.join('');
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function absolutePathOf(...candidates) {
  for (const candidate of candidates) {
    const text = typeof candidate === 'string' ? candidate.trim() : '';
    if (text && isAbsolute(text.replace(/\\/g, '/'))) return text;
  }
  return '';
}

function workspaceOf(rawRoot) {
  const clean = String(rawRoot || '').trim();
  if (!clean || !isAbsolute(clean.replace(/\\/g, '/'))) return { root: '', hash: '' };
  try {
    const root = normalizeWorkspaceRoot(clean, { collapseWorktree: true, requireExists: false });
    return { root, hash: workspaceHash(root, { requireExists: false }) };
  } catch {
    return { root: '', hash: '' };
  }
}

function resolveEvolutionWorkspace(runtime, options = {}) {
  const explicit = String(options.workspaceRoot || '').trim();
  if (explicit) return workspaceOf(explicit);
  let configured = '';
  try {
    configured = typeof runtime?.workspaceRoot === 'function' ? runtime.workspaceRoot() : '';
  } catch {
    configured = '';
  }
  return workspaceOf(configured);
}

/**
 * 判定一次命令工具结果的成败。
 * DSH 只在失败时附带 error，并以 `[exit code: N]` 标记非零退出；两者都没有时再按共享的报错分类兜底，
 * 避免把「静默成功」误判成失败，也避免非零退出被当成修复成功。
 */
function commandOutcome(text, errorFlag) {
  const raw = String(text || '');
  const exitMatch = /\[exit code: (\d+)\]/i.exec(raw);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const body = raw.replace(/\[exit code: \d+\]\s*$/i, '').trim();
  if (errorFlag) return { kind: 'fail', exitCode: exitCode === null ? 1 : exitCode, text: body || raw };
  if (exitCode === 0) return { kind: 'success', exitCode: 0, text: body };
  if (exitCode !== null && exitCode > 0) return { kind: 'fail', exitCode, text: body };
  if (!body) return { kind: 'success', exitCode: 0, text: '' };
  const category = classifyErrorCategory(body);
  if (category !== 'other' && !isNoiseErrorCategory(category)) {
    return { kind: 'fail', exitCode: null, text: body };
  }
  return { kind: 'success', exitCode: 0, text: body };
}

function editFingerprint(filePath) {
  const key = canonicalEditFileKey(filePath);
  if (!key) return '';
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 把一个 DSH 会话的事件折叠成摩擦信号。
 * 返回的信号与 `evolution-scan` 读取的 `friction_signals` 行同形：{ uid, ts, workspaceHash, conversationId, signalType, target, fingerprint, payload }。
 * 去重键沿用 `computeSignalUid`，因此同一批事件重复采集只会得到相同的 uid，落库时 INSERT OR IGNORE 幂等。
 */
function foldSessionFriction({ sessionId, workspace, events, sinceMs }) {
  const signals = [];
  const pendingCalls = [];
  const failed = [];
  const edits = new Map();
  const emittedEdits = new Set();
  let userTurns = 0;
  let lastSummary = '';
  let failureCount = 0;
  let closing = null;

  const emit = (signal) => {
    if (signal) signals.push(signal);
  };

  const finalizeClosing = () => {
    const current = closing;
    closing = null;
    if (!current || !current.text) return;
    const safe = redactCredentialText(current.text);
    let quote = '';
    const category = classifyDegradeText(safe, {
      isClosing: true,
      onMatch(section) {
        quote = section;
      }
    });
    if (!category) return;
    const fingerprint = createHash('sha256').update('degrade_event|' + category, 'utf8').digest('hex').slice(0, 16);
    const reason = classifyDegradeReason(quote || safe);
    emit({
      uid: computeSignalUid({
        ts: current.ts,
        conversationId: sessionId,
        signalType: 'degrade_event',
        target: category,
        fingerprint
      }),
      ts: current.ts,
      workspaceHash: workspace.hash,
      conversationId: sessionId,
      signalType: 'degrade_event',
      target: category,
      fingerprint,
      payload: {
        source: 'dsh_session',
        category,
        reason,
        quote: quoteOf(quote || safe),
        ...(lastSummary ? { contextSummary: lastSummary } : {})
      }
    });
  };

  const recordEdit = (rawPath, ts, toolName) => {
    const display = redactCredentialText(String(rawPath || '').trim()).replace(/\\/g, '/');
    if (!display) return;
    const fingerprint = editFingerprint(display);
    if (!fingerprint) return;
    if (edits.size >= MAX_TRACKED_EDITS && !edits.has(fingerprint)) return;
    const entry = edits.get(fingerprint) || { count: 0, display, emitted: emittedEdits.has(fingerprint), before: failureCount };
    entry.count += 1;
    edits.set(fingerprint, entry);
    const interleaved = failureCount > entry.before;
    if (entry.count < REPEAT_EDIT_THRESHOLD || (entry.emitted && !interleaved)) return;
    entry.emitted = true;
    emittedEdits.add(fingerprint);
    // 已计数的文件后续才出现「编辑、失败、再编辑」时只升级一次，避免同一文件重复计数。
    if (entry.signalUid) {
      const existing = signals.find((item) => item.uid === entry.signalUid);
      if (existing && interleaved) existing.payload.interleavedFailure = true;
      return;
    }
    const uid = computeSignalUid({
      ts,
      conversationId: sessionId,
      signalType: 'repeat_file_edit',
      target: display,
      fingerprint
    });
    entry.signalUid = uid;
    emit({
      uid,
      ts,
      workspaceHash: workspace.hash,
      conversationId: sessionId,
      signalType: 'repeat_file_edit',
      target: display,
      fingerprint,
      payload: { filePath: display, editCount: entry.count, interleavedFailure: interleaved, toolName: redactCredentialText(String(toolName || '')) }
    });
  };

  const recordFailure = (command, outcome, ts) => {
    const rawError = outcome.text || '';
    const commandTarget = command.slice(0, 240);
    const fingerprint = computeErrorFingerprint(rawError);
    if (!fingerprint) return;
    const safeError = redactCredentialText(rawError);
    const normalizedError = normalizeErrorText(safeError);
    const focused = extractErrorFocusText(safeError).replace(/\s+/g, ' ').trim();
    const errorSummary = (focused || redactCredentialText(outcome.text)).slice(0, 300);
    const category = classifyErrorCategory([errorSummary, normalizedError].filter(Boolean).join('\n') || commandTarget);
    const testFile = failedTestFile(command, safeError, category);
    const classification = testFile === null ? { category } : { category: 'test_failure', testFile };
    const program = extractCommandProgram(command);
    failureCount += 1;
    emit({
      uid: computeSignalUid({ ts, conversationId: sessionId, signalType: 'cmd_fail', target: commandTarget, fingerprint }),
      ts,
      workspaceHash: workspace.hash,
      conversationId: sessionId,
      signalType: 'cmd_fail',
      target: commandTarget,
      fingerprint,
      payload: {
        ...classification,
        commandTs: ts,
        command,
        program,
        exitCode: outcome.exitCode,
        errorSummary,
        normalizedError
      }
    });
    failed.push({ ...classification, command, program, fingerprint, errorSummary, ts });
    while (failed.length > MAX_RECENT_FAILED) failed.shift();
  };

  const recordFix = (command, ts) => {
    const minimum = ts - FAILED_TTL_MS;
    let matched = -1;
    for (let i = failed.length - 1; i >= 0; i -= 1) {
      const item = failed[i];
      if (!item || item.ts < minimum) continue;
      if (isSameCommandTarget(item.command, command)) {
        matched = i;
        break;
      }
    }
    if (matched < 0) return;
    const item = failed[matched];
    // 同一命令的旧失败记录一并移除，避免同一次修复反复产出线索。
    for (let i = failed.length - 1; i >= 0; i -= 1) {
      if (failed[i].ts < minimum || isSameCommandTarget(failed[i].command, command)) failed.splice(i, 1);
    }
    const target = `${item.command.slice(0, 100)} | ${item.errorSummary.slice(0, 130)}`;
    emit({
      uid: computeSignalUid({
        ts,
        conversationId: sessionId,
        signalType: 'cmd_fail_then_fix',
        target,
        fingerprint: item.fingerprint
      }),
      ts,
      workspaceHash: workspace.hash,
      conversationId: sessionId,
      signalType: 'cmd_fail_then_fix',
      target,
      fingerprint: item.fingerprint,
      payload: {
        ...(item.category ? { category: item.category } : {}),
        ...(item.testFile ? { testFile: item.testFile } : {}),
        failedCommand: item.command,
        successCommand: command,
        program: item.program || extractCommandProgram(command),
        errorSummary: item.errorSummary,
        failedTs: item.ts,
        fixedTs: ts
      }
    });
  };

  for (const event of events) {
    if (!event || !event.type) continue;
    const data = event.data || {};
    const ts = Number(event.time) || 0;
    if (sinceMs && ts && ts < sinceMs) continue;

    if (event.type === 'user/message') {
      finalizeClosing();
      const text = quoteOf(textOfContent(data.content));
      userTurns += 1;
      if (!text) continue;
      const categories = detectCorrections(text, {
        isFollowUp: userTurns > 1,
        contextSummary: lastSummary
      });
      for (const category of categories) {
        const fingerprint = createHash('sha256').update('user_feedback|' + category, 'utf8').digest('hex').slice(0, 16);
        const target = userTurns > 1 ? `${category}:${userTurns}` : category;
        emit({
          uid: computeSignalUid({
            ts,
            conversationId: sessionId,
            signalType: 'user_feedback',
            target,
            fingerprint
          }),
          ts,
          workspaceHash: workspace.hash,
          conversationId: sessionId,
          signalType: 'user_feedback',
          target: category,
          fingerprint,
          payload: { source: 'dsh_session', category, quote: text }
        });
      }
      continue;
    }

    if (event.type === 'assistant/message') {
      finalizeClosing();
      const text = textOfContent(data.message?.content);
      const summary = quoteOf(text).slice(0, MAX_QUOTE_CHARS);
      if (summary) lastSummary = summary;
      if (text) closing = { text, ts };
      continue;
    }

    if (event.type === 'tool/call') {
      const name = String(data.name || '');
      const args = parseArguments(data.arguments);
      pendingCalls.push({ callId: String(data.callId || ''), name, args, ts });
      if (pendingCalls.length > MAX_RECENT_FAILED * 2) pendingCalls.shift();
      // 出现工具调用后，上一个回复不再算「收尾回复」。
      closing = null;
      if (EDIT_TOOLS.has(name.toLowerCase())) {
        const filePath = absolutePathOf(
          args.path, args.filePath, args.file_path, args.absolute_path, args.AbsolutePath, args.TargetFile
        );
        if (filePath) recordEdit(filePath, ts, name);
      }
      continue;
    }

    if (event.type === 'tool/result') {
      const callId = String(data.callId || '');
      let index = callId ? pendingCalls.findIndex((item) => item.callId && item.callId === callId) : -1;
      if (index < 0) index = pendingCalls.length > 0 ? 0 : -1;
      const call = index >= 0 ? pendingCalls.splice(index, 1)[0] : null;
      if (!call || !COMMAND_TOOLS.has(call.name.toLowerCase())) continue;
      const command = String(call.args.command ?? call.args.CommandLine ?? call.args.cmd ?? call.args.script ?? '').trim();
      if (!command) continue;
      const text = textOfContent(data.message?.content) || textOfContent(data.content);
      const failedResult = Boolean(data.error || data.isError === true || data.message?.isError === true);
      const outcome = commandOutcome(text, failedResult);
      if (outcome.kind === 'fail') recordFailure(redactCredentialText(command), outcome, ts);
      else if (outcome.kind === 'success') recordFix(redactCredentialText(command), ts);
      continue;
    }

    if (event.type === 'step/end' || event.type === 'turn/end') finalizeClosing();
  }
  finalizeClosing();

  return { signals, userTurns };
}

function sessionWorkspace(cwd) {
  return workspaceOf(cwd);
}

function isEvolveRoundSession(header, events) {
  const titleOf = (value) => (typeof value === 'string' ? value.trim() : '');
  const direct = titleOf(header?.title);
  if (direct.startsWith(EVOLVE_CONVERSATION_TITLE_PREFIX)) return true;
  for (const event of events) {
    if (event?.type !== 'session/title') continue;
    const title = titleOf(event.data?.title) || titleOf(event.data?.text);
    if (title.startsWith(EVOLVE_CONVERSATION_TITLE_PREFIX)) return true;
  }
  return false;
}

/**
 * 从最近的 DSH 会话采集摩擦信号与证据。
 *
 * @param {object} ctx Cordis 插件上下文（用 `ctx.get('sessionQuery')` 取会话）
 * @param {object} runtime 宿主运行时
 * @param {{ sinceDays?: number, maxSessions?: number, maxSignals?: number, now?: number, sessionId?: string }} [options]
 * @returns {Promise<object>} `{ supported, reason, signals, sessions, skipped, unsupported, window }`
 */
export async function collectEvolutionInputs(ctx, runtime, options = {}) {
  const now = normaliseNow(options.now);
  const sinceDays = Math.min(90, Math.max(1, Math.trunc(Number(options.sinceDays) || DEFAULT_SINCE_DAYS)));
  const maxSessions = Math.min(MAX_SESSIONS_LIMIT, Math.max(1, Math.trunc(Number(options.maxSessions) || DEFAULT_MAX_SESSIONS)));
  const maxSignals = Math.min(4000, Math.max(1, Math.trunc(Number(options.maxSignals) || DEFAULT_MAX_SIGNALS)));
  const sinceMs = now - sinceDays * DAY_MS;
  const base = {
    supported: false,
    reason: '',
    signals: [],
    sessions: [],
    skipped: { seeded: 0, evolveRounds: 0, unreadable: 0, empty: 0, truncated: 0 },
    unsupported: [],
    window: { now, sinceMs, sinceDays, maxSessions }
  };

  const query = (() => {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
    } catch {
      return undefined;
    }
  })();
  if (!query || typeof query.listSessions !== 'function') {
    return { ...base, reason: '宿主机没有 sessionQuery.listSessions，无法读取 DSH 会话' };
  }

  let records;
  try {
    records = await query.listSessions(options.signal);
  } catch (error) {
    return { ...base, reason: `列会话失败：${String(error && error.message ? error.message : error)}` };
  }
  const headers = (Array.isArray(records) ? records : [])
    .map((record) => (record && record.header ? record.header : null))
    .filter((header) => header && String(header.id || '').trim());
  if (headers.length === 0) {
    return { ...base, supported: true, reason: '宿主会话列表为空' };
  }

  const wanted = String(options.sessionId || '').trim();
  const candidates = [];
  for (const header of headers) {
    const id = String(header.id || '');
    if (wanted && id !== wanted) continue;
    if (header.isSeeded === true) {
      base.skipped.seeded += 1;
      continue;
    }
    candidates.push(header);
  }
  candidates.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  if (candidates.length > maxSessions) base.skipped.truncated = candidates.length - maxSessions;

  const sessions = [];
  const signals = [];
  for (const header of candidates.slice(0, maxSessions)) {
    if (options.signal && options.signal.aborted) break;
    const id = String(header.id || '');
    let snapshot = null;
    try {
      snapshot = typeof query.readSession === 'function' ? await query.readSession(id) : null;
    } catch {
      base.skipped.unreadable += 1;
      continue;
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
    if (isEvolveRoundSession(header, events)) {
      // 提炼自身产生的会话不能反过来成为素材，否则会自我强化。
      base.skipped.evolveRounds += 1;
      continue;
    }
    if (events.length === 0) {
      base.skipped.empty += 1;
      continue;
    }
    const sessionHeader = snapshot?.session?.header || header;
    const workspace = sessionWorkspace(sessionHeader?.cwd || header.cwd);
    const folded = foldSessionFriction({
      sessionId: id,
      workspace,
      events: events.slice(0, MAX_EVENTS_PER_SESSION),
      sinceMs
    });
    sessions.push({
      sessionId: id,
      workspaceHash: workspace.hash,
      events: Math.min(events.length, MAX_EVENTS_PER_SESSION),
      signals: folded.signals.length,
      turns: folded.userTurns
    });
    for (const signal of folded.signals) {
      if (signals.length >= maxSignals) break;
      signals.push(signal);
    }
    if (signals.length >= maxSignals) {
      base.skipped.truncated += 1;
      break;
    }
  }

  return {
    ...base,
    supported: true,
    signals,
    sessions,
    unsupported: [
      {
        capability: 'inject_outcome',
        reason: 'DSH 没有 AG 的注入回采通道（无 tiangong deferContext 记账），本轮不产出该类型线索'
      }
    ]
  };
}

/**
 * 读取演进库汇总，区分「库还没建（诚实空集）」与「库存在但读不出来」。
 * getEvolutionSummary 自身是 Fail-Open：出错时返回 dbExists:false 的空汇总，
 * 所以这里用库文件是否存在做交叉核对；库存在却没拿到 dbExists:true 就按读取失败上报。
 * @returns {{ ok: true, summary: object } | { ok: false, error: string }}
 */
export function readEvolutionSummaryState(dataDir) {
  let dbPath = '';
  try {
    dbPath = getEvolutionDbPath(dataDir);
  } catch (error) {
    return { ok: false, error: `无法解析演进库路径：${errorText(error)}` };
  }
  let exists = false;
  try {
    exists = existsSync(dbPath);
  } catch (error) {
    return { ok: false, error: `无法确认演进库文件：${errorText(error)}` };
  }
  let summary;
  try {
    summary = getEvolutionSummary({ dataDir });
  } catch (error) {
    return { ok: false, error: `演进库汇总读取失败：${errorText(error)}` };
  }
  if (!summary || typeof summary !== 'object') {
    return { ok: false, error: '演进库汇总返回为空，收件箱与线索计数不可知' };
  }
  if (summary.dbExists !== true) {
    // 库文件在却拿不到 dbExists:true，说明打开或查询失败，不能把空汇总当作「全 0」。
    if (exists) return { ok: false, error: '演进库存在但无法读取，收件箱与线索计数不可知' };
    return { ok: true, summary };
  }
  return { ok: true, summary };
}

/**
 * 只读统计：未处理线索数与展示门槛。summary 与上一轮记录都区分「确实没有」和「读不出来」。
 * ok:false 时 reason 是 summary_unreadable 或 last_run_unreadable，调用方必须停下并显示 error。
 */
function readEvidenceFacts(dataDir, collectedCount, nowMs) {
  const summaryState = readEvolutionSummaryState(dataDir);
  const lastState = readLastRun(dataDir);
  const policy = (() => {
    try {
      return readEvolutionPolicy({ dataDir });
    } catch {
      return { projectSignals: DEFAULT_EVIDENCE_THRESHOLD };
    }
  })();
  const summary = summaryState.ok ? summaryState.summary : null;
  const last = lastState.ok ? lastState.record : null;
  const breakdown = summary?.signalsBreakdown || {};
  const pending = Math.max(
    0,
    Math.trunc(Number(breakdown.deterministicPending) || 0) + Math.trunc(Number(breakdown.evolvePending) || 0)
  );
  const now = normaliseNow(nowMs);
  // AG 的自动门槛面向语义提炼（默认 10 条）。DSH 的自动产出来自确定性挖掘，
  // 它自身的门槛是「同一指纹 >=3 次且跨 >=2 会话」，所以这里把展示门槛压到同一数量级，
  // 否则小项目永远达不到 AG 的语义门槛，自动路径形同关闭。
  const policyThreshold = Math.max(1, Math.trunc(Number(policy?.projectSignals) || DEFAULT_EVIDENCE_THRESHOLD));
  const failure = !summaryState.ok
    ? { reason: 'summary_unreadable', error: summaryState.error }
    : !lastState.ok
      ? { reason: 'last_run_unreadable', error: lastState.error }
      : { reason: '', error: '' };
  return {
    ok: failure.reason === '',
    reason: failure.reason,
    error: failure.error,
    summaryOk: summaryState.ok,
    summaryError: summaryState.ok ? '' : summaryState.error,
    lastOk: lastState.ok,
    lastError: lastState.ok ? '' : lastState.error,
    summary,
    last,
    policy,
    pendingSignals: pending + Math.max(0, Math.trunc(Number(collectedCount) || 0)),
    threshold: Math.min(policyThreshold, DETERMINISTIC_EVIDENCE_FLOOR),
    // 上一轮记录不可读时不能当作「从没跑过」而放行周窗口。
    weeklyDue: lastState.ok && (!last || !last.ts || now - last.ts >= WEEK_MS)
  };
}

/** 宿主空闲事实：DSH 的 agent 有 idle / running 两个状态，服务缺失时按不可核实处理。 */
function readIdleFacts(ctx) {
  const service = (() => {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
    } catch {
      return undefined;
    }
  })();
  if (!service || typeof service.list !== 'function') return { known: false, running: 0, total: 0 };
  try {
    const list = service.list();
    const agents = Array.isArray(list) ? list : [];
    return { known: true, running: agents.filter((agent) => agent && agent.status === 'running').length, total: agents.length };
  } catch {
    return { known: false, running: 0, total: 0 };
  }
}

/** 余额与预算事实：只接收调用方核实的快照，缺省即不可知。 */
function readMoneyFacts(lows) {
  const source = lows && typeof lows === 'object' ? lows : {};
  const balance = source.balance && typeof source.balance === 'object' ? source.balance : null;
  const budget = source.budget && typeof source.budget === 'object' ? source.budget : null;
  return {
    balance: balance
      ? { known: balance.known === true, fresh: balance.fresh === true, remaining: Number(balance.remaining), source: String(balance.source || 'caller') }
      : { known: false, fresh: false, remaining: Number.NaN, source: 'none' },
    budget: budget
      ? { configured: budget.configured === true, remaining: Number(budget.remaining) }
      : { configured: false, remaining: Number.NaN }
  };
}

/**
 * 读取上一轮运行记录，必须区分三种结果：
 * - 库或记录确实还不存在：`{ ok:true, record:null }`（首次运行）；
 * - 读到合法记录：`{ ok:true, record:{...} }`；
 * - 库存在但打不开、查询失败或 JSON 损坏：`{ ok:false, error }`。
 * 读不出来时调用方必须停下并说明原因，不能当成「从未运行」绕过幂等窗口。
 */
function readLastRun(dataDir) {
  let db = null;
  try {
    let exists = false;
    try {
      exists = existsSync(getEvolutionDbPath(dataDir));
    } catch (error) {
      return { ok: false, error: `无法确认演进库文件：${errorText(error)}` };
    }
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) {
      if (exists) return { ok: false, error: '演进库存在但无法读取，上一轮运行记录不可知' };
      return { ok: true, record: null };
    }
    const raw = String(db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(LAST_RUN_KEY)?.value || '');
    if (!raw) return { ok: true, record: null };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: '上一轮运行记录不是合法 JSON，无法确认幂等窗口' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '上一轮运行记录格式异常，无法确认幂等窗口' };
    }
    return {
      ok: true,
      record: {
        runId: String(parsed.runId || ''),
        ts: Math.max(0, Math.trunc(Number(parsed.ts) || 0)),
        trigger: String(parsed.trigger || ''),
        reason: String(parsed.reason || ''),
        windowKey: String(parsed.windowKey || ''),
        signals: Math.max(0, Math.trunc(Number(parsed.signals) || 0)),
        inserted: Math.max(0, Math.trunc(Number(parsed.inserted) || 0)),
        proposals: Array.isArray(parsed.proposals) ? parsed.proposals : []
      }
    };
  } catch (error) {
    return { ok: false, error: `上一轮运行记录读取失败：${errorText(error)}` };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function proposalBriefs(dataDir, sinceMs) {
  const items = listInboxProposals({ dataDir, status: 'pending', limit: MAX_INBOX_LIST });
  return items
    .filter((item) => item.createdMs >= sinceMs)
    .map((item) => ({
      id: item.id,
      targetKind: item.targetKind,
      title: item.title,
      workspaceHash: item.workspaceHash,
      createdMs: item.createdMs
    }));
}

function summariseScan(scan, scope) {
  if (!scan || typeof scan !== 'object') return null;
  return {
    scope,
    workspaceHash: String(scan.workspaceHash || ''),
    dbExists: scan.dbExists === true,
    sessions: Math.max(0, Math.trunc(Number(scan.sessions) || 0)),
    sinceDays: Math.max(0, Math.trunc(Number(scan.sinceDays) || 0)),
    totals: {
      presentedSignals: Math.max(0, Math.trunc(Number(scan.totals?.presentedSignals) || 0)),
      windowSignals: Math.max(0, Math.trunc(Number(scan.totals?.windowSignals) || 0)),
      clusters: Math.max(0, Math.trunc(Number(scan.totals?.clusters) || 0)),
      presentedClusters: Math.max(0, Math.trunc(Number(scan.totals?.presentedClusters) || 0)),
      attributedSignals: Math.max(0, Math.trunc(Number(scan.totals?.attributedSignals) || 0))
    },
    clusters: (Array.isArray(scan.clusters) ? scan.clusters : []).slice(0, MAX_CLUSTER_SUMMARY).map((cluster) => ({
      key: String(cluster.key || ''),
      type: String(cluster.type || ''),
      category: String(cluster.category || ''),
      signals: Array.isArray(cluster.signalIds) ? cluster.signalIds.length : 0
    }))
  };
}

function runScan({ dataDir, workspace, now, sinceDays }) {
  const common = { dataDir, appDataDir: '', sinceDays, now, evidenceLimit: 0 };
  if (workspace.root && workspace.hash) {
    try {
      // 只读扫描：不写审阅票据，不打开 AG 会话转录取证。
      return { scan: scanWorkspaceEvolution({ ...common, workspaceRoot: workspace.root, issueTicket: false }), scope: 'workspace' };
    } catch {
      // 工作区不可扫描时退回全局口径，不阻断本轮。
    }
  }
  return { scan: scanGlobalEvolution(common), scope: 'global' };
}

function buildWindowKey(switches, now) {
  const intervalMs = Math.max(60_000, Math.trunc(Number(switches?.miningIntervalMs) || 6 * 3_600_000));
  return `${Math.floor(now / intervalMs)}`;
}

/**
 * 执行一次提炼。认领 → 采集 → 扫描 → 确定性挖掘 → 收件箱 → 记录。
 *
 * 幂等：同一时间窗（`miningIntervalHours`）内再次触发直接复用上一轮结果，不重复写库；
 * 认领失败（CLI 独占锁）时也不写任何记录。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ trigger?: 'manual' | 'schedule', ctx?: object, dryRun?: boolean, now?: number,
 *   workspaceRoot?: string, lows?: { balance?: object, budget?: object }, sessionId?: string }} [options]
 * @returns {Promise<{ ok: boolean, ran: boolean, reason: string, reasons: string[], proposals: object[], runId: string }>}
 */
export async function runEvolutionOnce(runtime, options = {}) {
  const trigger = options.trigger === 'schedule' ? 'schedule' : 'manual';
  const manual = trigger === 'manual';
  const now = normaliseNow(options.now);
  const dryRun = options.dryRun === true;
  const state = stateOf(runtime);
  const result = {
    ok: true,
    ran: false,
    reason: '',
    reasons: [],
    proposals: [],
    runId: '',
    trigger,
    windowKey: '',
    signals: { collected: 0, inserted: 0 },
    scan: null,
    mining: null,
    dryRun,
    at: now
  };

  let dataDir;
  let switches;
  try {
    dataDir = dataDirOf(runtime);
    switches = readEvolutionSwitches(runtime);
  } catch {
    return { ...result, ok: false, reason: 'settings_unknown', reasons: [GATE_REASONS.settings_unknown] };
  }
  if (!switches.moduleEnabled) {
    return { ...result, reason: 'disabled', reasons: [GATE_REASONS.module_disabled] };
  }
  if (!manual && !switches.autoEvolveEnabled) {
    return { ...result, reason: 'auto_disabled', reasons: [GATE_REASONS.auto_disabled] };
  }
  if (state.running) {
    return { ...result, reason: 'busy', reasons: [GATE_REASONS.task_limit] };
  }

  const windowKey = buildWindowKey(switches, now);
  result.windowKey = windowKey;
  const previousState = readLastRun(dataDir);
  if (!previousState.ok) {
    // 读不出来时不能当「从未运行」：停下并说明原因，避免绕过同窗与 24 小时窗口重复自动提炼。
    return { ...result, ok: false, ran: false, reason: 'last_run_unreadable', reasons: [previousState.error] };
  }
  const previous = previousState.record;
  if (previous && previous.windowKey === windowKey) {
    // 同一轮已处理过：复用上一轮的认领结果，不重复采集或写库。
    return {
      ...result,
      reason: 'same_window',
      runId: previous.runId,
      proposals: previous.proposals,
      signals: { collected: previous.signals, inserted: previous.inserted }
    };
  }

  const ctx = options.ctx || runtime.evolution?.ctx || null;
  const workspace = resolveEvolutionWorkspace(runtime, options);

  // 先用「证据永远充足」做一次预检：余额、空闲、开关任一不通过就不必读会话，
  // 暂停期间不产生额外扫描开销。证据门槛留到采集之后再判。
  const precheck = evaluateDshEvolutionGates(runtime, {
    manual,
    now,
    idle: readIdleFacts(ctx),
    ...readMoneyFacts(options.lows),
    taskLimit: { running: state.running ? 1 : 0, cap: MAX_CONCURRENT_RUNS },
    projectWindow: { lastRunMs: previous?.ts || 0, windowMs: PROJECT_WINDOW_MS },
    newEvidence: { presentedSignals: 1, threshold: 1, weeklyDue: true }
  });
  result.reasons = precheck.reasons;
  if (!precheck.allowed) {
    return { ...result, reason: precheck.codes[0] || 'paused', windowKey };
  }

  const collected = await collectEvolutionInputs(ctx, runtime, {
    now,
    sinceDays: DEFAULT_SINCE_DAYS,
    maxSessions: options.maxSessions,
    sessionId: options.sessionId,
    signal: options.signal
  });
  result.signals.collected = collected.signals.length;
  if (!collected.supported) {
    // 读不到会话就不能声称「没有证据」：保留手动入口，并把原因写清楚。
    return { ...result, reason: 'session_query_unavailable', reasons: [collected.reason || '无法读取 DSH 会话'] };
  }

  const evidence = readEvidenceFacts(dataDir, collected.signals.length, now);
  if (!evidence.ok) {
    return { ...result, ok: false, ran: false, reason: evidence.reason, reasons: [evidence.error] };
  }
  const gate = evaluateDshEvolutionGates(runtime, {
    manual,
    now,
    idle: readIdleFacts(ctx),
    ...readMoneyFacts(options.lows),
    taskLimit: { running: state.running ? 1 : 0, cap: MAX_CONCURRENT_RUNS },
    projectWindow: { lastRunMs: previous?.ts || 0, windowMs: PROJECT_WINDOW_MS },
    newEvidence: {
      presentedSignals: evidence.pendingSignals,
      threshold: evidence.threshold,
      weeklyDue: evidence.weeklyDue
    }
  });
  result.reasons = gate.reasons;
  if (!gate.allowed) {
    return { ...result, reason: gate.codes[0] || 'paused', windowKey };
  }

  const scanned = runScan({ dataDir, workspace, now, sinceDays: DEFAULT_SINCE_DAYS });
  result.scan = summariseScan(scanned.scan, scanned.scope);
  if (dryRun) {
    return { ...result, reason: 'dry_run', scan: result.scan };
  }

  let lock;
  try {
    lock = acquireExclusiveLock({ dataDir, now });
  } catch (error) {
    lock = { acquired: false, reason: 'error', error: errorText(error) };
  }
  if (!lock || lock.acquired !== true) {
    const lockReason = String(lock?.reason || 'error');
    if (lockReason === 'exclusive_lock') {
      // 只有确实是「另一任务持有有效锁」才算正常占用。
      return {
        ...result,
        ok: true,
        ran: false,
        reason: 'exclusive_lock',
        reasons: ['演进库正在被其它任务维护，稍后再试']
      };
    }
    if (lockReason === 'legacy_fallback') {
      return {
        ...result,
        ok: false,
        ran: false,
        reason: 'db_not_ready',
        reasons: ['演进库尚未迁入天工目录，本轮不执行']
      };
    }
    // 锁实现故障（路径不可用、权限、IO 错误或抛异常）不是「被占用」，必须如实报失败。
    return {
      ...result,
      ok: false,
      ran: false,
      reason: 'lock_failed',
      reasons: [`获取演进库独占锁失败（${lockReason}），本轮不执行`]
    };
  }

  state.running = true;
  state.startedAt = now;
  try {
    // 取得写锁后复核窗口：另一进程可能刚刚完成同一轮的写入。
    const againState = readLastRun(dataDir);
    if (!againState.ok) {
      return { ...result, ok: false, ran: false, reason: 'last_run_unreadable', reasons: [againState.error] };
    }
    const again = againState.record;
    if (again && again.windowKey === windowKey) {
      return {
        ...result,
        reason: 'same_window',
        runId: again.runId,
        proposals: again.proposals,
        signals: { collected: collected.signals.length, inserted: again.inserted }
      };
    }

    const inserted = collected.signals.length > 0
      ? insertFrictionSignals(collected.signals, { dataDir, skipIfLocked: false, now })
      : { ok: true, inserted: 0, skipped: false };
    if (!inserted || inserted.ok === false) {
      return {
        ...result,
        ok: false,
        reason: 'signal_insert_failed',
        reasons: [String(inserted?.error || '摩擦信号写入失败')]
      };
    }
    result.signals.inserted = Math.max(0, Math.trunc(Number(inserted.inserted) || 0));

    const mining = runDeterministicMining({
      dataDir,
      workspaceHash: workspace.hash || '',
      workspaceRoot: workspace.root || '',
      appDataDir: '',
      settings: (() => {
        try {
          return runtime.settings();
        } catch {
          return null;
        }
      })(),
      now,
      skipIfLocked: false
    });
    result.mining = mining
      ? {
        ok: mining.ok !== false,
        skipped: mining.skipped === true,
        reason: String(mining.reason || ''),
        r1: mining.r1 ? { created: mining.r1.proposalsCreated, deduplicated: mining.r1.deduplicated } : null,
        r2: mining.r2 ? { created: mining.r2.proposalsCreated, deduplicated: mining.r2.deduplicated } : null
      }
      : null;

    const runId = buildRunId(now);
    result.runId = runId;
    result.proposals = proposalBriefs(dataDir, now - 1);
    result.ran = true;
    result.reason = mining?.ok === false ? 'mining_failed' : 'ok';
    if (mining?.ok === false) result.reasons = [String(mining.reason || '确定性挖掘失败')];

    const recorded = {
      runId,
      ts: now,
      trigger,
      reason: result.reason,
      windowKey,
      signals: collected.signals.length,
      inserted: result.signals.inserted,
      proposals: result.proposals,
      mining: result.mining,
      scan: result.scan ? { scope: result.scan.scope, presentedSignals: result.scan.totals.presentedSignals } : null
    };
    if (!writeEvolutionMeta(LAST_RUN_KEY, JSON.stringify(recorded), { dataDir, skipIfLocked: false, now })) {
      result.reasons = [...result.reasons, '上一轮记录未能写入，幂等窗口可能失效'];
    }
    return result;
  } finally {
    state.running = false;
    state.startedAt = 0;
    try {
      releaseExclusiveLock(lock);
    } catch {
      // 释放失败留给锁的过期机制处理
    }
  }
}

function buildRunId(now) {
  return `dsh-${now}-${createHash('sha256').update(`${now}:${process.pid}`).digest('hex').slice(0, 8)}`;
}

/**
 * 汇总演进状态。这是只读操作，任何失败都降级成明确的缺项说明。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ balance?: object, budget?: object } | null} [lows] 调用方核实的余额或预算快照；缺省即不可知
 */
export function getEvolutionStatus(runtime, lows = null) {
  const now = normaliseNow(undefined);
  const state = stateOf(runtime);
  let dataDir = '';
  let switches = null;
  let settingsError = '';
  try {
    dataDir = dataDirOf(runtime);
  } catch (error) {
    settingsError = errorText(error);
  }
  try {
    switches = readEvolutionSwitches(runtime);
  } catch {
    switches = null;
  }

  const evidence = dataDir
    ? readEvidenceFacts(dataDir, 0, now)
    : {
      ok: false,
      reason: 'data_dir_unavailable',
      error: settingsError || '宿主数据目录不可用',
      summaryOk: false,
      summaryError: settingsError || '宿主数据目录不可用',
      lastOk: false,
      lastError: settingsError || '宿主数据目录不可用',
      summary: null,
      last: null,
      pendingSignals: 0,
      threshold: DEFAULT_EVIDENCE_THRESHOLD,
      weeklyDue: false
    };
  const summaryOk = evidence.summaryOk === true;
  const lastOk = evidence.lastOk === true;
  const summary = summaryOk ? evidence.summary : null;
  const lastRun = lastOk ? evidence.last : null;
  const inboxCounts = summary?.inboxByStatus || { pending: 0, approved: 0, rejected: 0 };
  const pending = dataDir && summaryOk
    ? (() => {
      try {
        return listInboxProposals({ dataDir, status: 'pending', limit: 5 }).map((item) => ({
          id: item.id,
          targetKind: item.targetKind,
          title: item.title,
          createdMs: item.createdMs
        }));
      } catch {
        return [];
      }
    })()
    : [];
  const gate = switches
    ? evaluateDshEvolutionGates(runtime, {
      manual: false,
      now,
      idle: readIdleFacts(runtime.evolution?.ctx || null),
      ...readMoneyFacts(lows),
      taskLimit: { running: state.running ? 1 : 0, cap: MAX_CONCURRENT_RUNS },
      projectWindow: { lastRunMs: lastRun?.ts || 0, windowMs: PROJECT_WINDOW_MS },
      newEvidence: {
        presentedSignals: evidence.pendingSignals,
        threshold: evidence.threshold,
        weeklyDue: evidence.weeklyDue
      }
    })
    : { allowed: false, reasons: [GATE_REASONS.settings_unknown], codes: ['settings_unknown'] };

  const readErrors = [];
  if (dataDir && !summaryOk) {
    readErrors.push({ scope: 'summary', code: 'evolution_summary_unreadable', message: evidence.summaryError });
  }
  if (dataDir && !lastOk) {
    readErrors.push({ scope: 'lastRun', code: 'last_run_unreadable', message: evidence.lastError });
  }
  // 读取失败时不能报「允许自动」：把不可核实的原因并入门禁结果，面板与调用方看到同一份依据。
  const automaticReasons = [...gate.reasons];
  const automaticCodes = Array.isArray(gate.codes) ? [...gate.codes] : [];
  for (const entry of readErrors) {
    if (!automaticCodes.includes(entry.code)) {
      automaticCodes.push(entry.code);
      automaticReasons.push(`演进数据不可核实：${entry.message}`);
    }
  }
  const automaticAllowed = gate.allowed === true && readErrors.length === 0;

  return {
    ok: Boolean(switches) && !settingsError && readErrors.length === 0,
    error: settingsError,
    readErrors,
    enabled: Boolean(switches?.moduleEnabled),
    switches: switches
      ? {
        enabled: switches.enabled,
        guardEnabled: switches.guardEnabled,
        evolutionEnabled: switches.evolutionEnabled,
        autoEvolveEnabled: switches.autoEvolveEnabled,
        frictionCollectionEnabled: switches.frictionCollectionEnabled,
        miningIntervalHours: switches.miningIntervalHours,
        inboxSoftCap: switches.inboxSoftCap
      }
      : null,
    scheduler: {
      scheduled: Boolean(state.timer),
      intervalMs: state.timerMs || EVOLUTION_INTERVAL_MS,
      running: state.running,
      lastError: state.error
    },
    automatic: {
      allowed: automaticAllowed,
      reasons: automaticReasons,
      codes: automaticCodes,
      paused: !automaticAllowed,
      message: describeGateReasons({ reasons: automaticReasons })
    },
    balance: {
      available: false,
      reason: UNSUPPORTED_CAPABILITIES[1].reason
    },
    lastRun,
    lastRunKnown: lastOk,
    lastRunError: lastOk ? '' : String(evidence.lastError || ''),
    inbox: summaryOk ? {
      known: true,
      pending: Math.max(0, Math.trunc(Number(inboxCounts.pending) || 0)),
      approved: Math.max(0, Math.trunc(Number(inboxCounts.approved) || 0)),
      rejected: Math.max(0, Math.trunc(Number(inboxCounts.rejected) || 0)),
      latest: pending
    } : {
      known: false,
      pending: null,
      approved: null,
      rejected: null,
      latest: [],
      reason: evidence.summaryError
    },
    signals: summaryOk ? {
      known: true,
      total: Math.max(0, Math.trunc(Number(summary?.signalsTotal) || 0)),
      unprocessed: Math.max(0, Math.trunc(Number(summary?.signalsUnprocessed) || 0)),
      pendingEvolve: Math.max(0, Math.trunc(Number(evidence.pendingSignals) || 0))
    } : {
      known: false,
      total: null,
      unprocessed: null,
      pendingEvolve: null,
      reason: evidence.summaryError
    },
    unsupported: UNSUPPORTED_CAPABILITIES,
    checkedAt: now
  };
}

/**
 * 按 30 分钟节奏检查一次是否该自动提炼。
 * 只有自动演进开关与总开关同时开启时才排程；返回的 disposer 会清掉定时器。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ interval?: (cb: () => void, ms: number) => (void | (() => void)) }} timer 宿主 `ctx.timer`
 * @param {{ intervalMs?: number }} [options]
 */
export function scheduleEvolution(runtime, timer, options = {}) {
  const state = stateOf(runtime);
  const disposeCurrent = () => {
    if (!state.timer) return;
    try {
      state.timer();
    } catch {
      // 定时器取消失败不影响卸载
    }
    state.timer = null;
    state.timerMs = 0;
  };
  disposeCurrent();

  let switches;
  try {
    switches = readEvolutionSwitches(runtime);
  } catch {
    safeLog(runtime, 'evolution/schedule-skipped', { reason: 'settings_unknown' });
    return () => {};
  }
  if (!switches.moduleEnabled || !switches.autoEvolveEnabled) {
    safeLog(runtime, 'evolution/schedule-skipped', {
      reason: switches.moduleEnabled ? 'auto_disabled' : 'module_disabled'
    });
    return () => {};
  }
  if (!timer || typeof timer.interval !== 'function') {
    safeLog(runtime, 'evolution/schedule-skipped', { reason: 'timer_unavailable' });
    return () => {};
  }

  const intervalMs = Math.max(60_000, Math.trunc(Number(options.intervalMs) || EVOLUTION_INTERVAL_MS));
  const tick = () => {
    if (state.running) return;
    const run = async () => {
      try {
        const outcome = await runEvolutionOnce(runtime, { trigger: 'schedule' });
        if (outcome.ran) safeLog(runtime, 'evolution/tick', { runId: outcome.runId, proposals: outcome.proposals.length });
      } catch (error) {
        state.error = String(error && error.message ? error.message : error);
        safeLog(runtime, 'evolution/tick-failed', { error: state.error });
      }
    };
    void run();
  };

  const dispose = timer.interval(tick, intervalMs);
  state.timer = typeof dispose === 'function' ? dispose : null;
  state.timerMs = intervalMs;
  safeLog(runtime, 'evolution/scheduled', { intervalMs });
  return () => {
    disposeCurrent();
  };
}

function safeLog(runtime, kind, payload) {
  try {
    runtime?.logger?.log?.(kind, payload);
  } catch {
    // 日志失败不影响演进链路
  }
}
