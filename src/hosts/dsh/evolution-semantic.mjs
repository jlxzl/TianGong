/**
 * DSH 语义提炼回合（H05）
 *
 * 职责：把「导出一轮证据 → 交给模型只读提炼 → 回收 proposals.json → 导入演进库」接成一条可重放的链路。
 *
 * 与 Antigravity 的差别（本文件必须自己兜住的部分）：
 * - 没有「天工演进」AG 项目、没有 AG 会话服务、没有 evolution CLI：触发入口是宿主控制台，
 *   模型执行器由调用方注入（`options.runAgent` 或 `runtime.evolution.runAgent`），本文件不创建会话、不联网、不跑子进程。
 * - 因此共享提示词生成器里的 CLI 导入命令与 mark-reviewed 命令在 DSH 不可执行：本文件在保留其余协议的前提下，
 *   把这两行替换成宿主导入/收尾说明，并在文本末尾追加「DSH 宿主执行说明」。规则正文仍按共享实现写入与校验。
 * - 回合编号由 `evolve_runs` 行给出。本文件不猜编号：先登记本轮主题许可，再按回合目录名从库里解析 runId，
 *   解析不出就返回 `run_id_unresolved`，并把刚登记的回合标记失败，避免它一直占着「进行中」。
 *
 * 硬约束：
 * - 结果不明（执行器抛错、超时、proposals.json 缺失或格式错误）时不得再导出新回合：保持该回合为进行中并返回
 *   `result_unknown` / `format_invalid` 加恢复入口；只有同一回合明确导入完成后，重复调用才返回 `replayed: true`。
 * - 全程不写 proposals.json、不改记忆、不审批提案、不递归调用自身（`skipSelfEvolve` 标记）。
 * - 所有失败走结构化返回，不抛错；路径与凭据检查复用共享核心。
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

import {
  attachEvolutionRun,
  failEvolutionRun,
  importEvolutionReport,
  startEvolutionRun,
  validEvolutionConversationId
} from '../../core/evolution-reports.mjs';
import { markWorkspaceEvolveReviewed } from '../../core/evolution-scan.mjs';
import {
  openEvolutionDb,
  readEvolutionMeta,
  withExclusiveLock,
  writeEvolutionMeta
} from '../../core/evolution-store.mjs';
import { exportEvolveRound } from '../../core/evolve-round-export.mjs';
import {
  buildEvolveRoundPrompt,
  getEvolveRulesPath,
  getEvolveRunsRoot,
  unsafeRoundArgument,
  writeEvolveRules
} from '../../core/evolve-workspace.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../../core/workspace-key.mjs';
import { readEvolutionSwitches } from './evolution-gates.mjs';

const DAY_MS = 86_400_000;
const DEFAULT_SINCE_DAYS = 7;
/** 进行中回合的最长认领期：超过后按「已放弃」关闭，允许重新导出；24 小时内一律不重复创建。 */
const RUNNING_TTL_MS = DAY_MS;
const MAX_PROPOSAL_BYTES = 8 * 1024 * 1024;
const RUN_DIR_NAME = /^[a-z0-9_-]{1,120}$/i;
const STATE_KEY_PREFIX = 'dsh_semantic_round:';
const LAST_STATE_KEY = 'dsh_semantic_last';
const DEFAULT_INBOX_SOFT_CAP = 100;
const CHECK_RUN_FIRST = 'check_run_first';
const COMPLETE_ENTRY = '控制台 evolution.semantic.complete（参数 {"runId": <编号>, "report": {...}}）';

function normaliseNow(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function errorText(error) {
  return String(error && error.message ? error.message : error || '');
}

function dataDirOf(runtime) {
  const dir = runtime && runtime.host ? runtime.host.dataDir : '';
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('宿主数据目录不可用');
  return dir;
}

function normaliseSinceDays(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SINCE_DAYS;
  return Math.min(90, Math.max(1, n));
}

function runsRoot(dataDir) {
  return getEvolveRunsRoot({ dataDir });
}

function roundDir(dataDir, name) {
  return join(runsRoot(dataDir), name);
}

/**
 * 解析执行器：调用方注入优先，其次宿主预置的 `runtime.evolution.runAgent`。
 * 缺省时按「引擎不可用」返回，仍给出提示词供手动入口使用。
 */
export function resolveSemanticExecutor(runtime, options = {}) {
  const injected = options && typeof options.runAgent === 'function' ? options.runAgent : null;
  if (injected) return injected;
  const hook = runtime && runtime.evolution && typeof runtime.evolution.runAgent === 'function'
    ? runtime.evolution.runAgent
    : null;
  return hook;
}

function engineState(executor) {
  return executor ? 'injected' : 'unavailable';
}

// =============================================================================
// 库读取：回合行、进行中回合、目录名 → runId
// =============================================================================

/** 只读取一个回合行；库打不开或没有该行返回 null。 */
function readRunRow(dataDir, runId) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return null;
    const row = db.prepare(
      'SELECT id, status, kind, workspace_hash, conversation_id, started_ms, finished_ms, summary_json ' +
      'FROM evolve_runs WHERE id=?'
    ).get(runId);
    if (!row) return null;
    let summary = null;
    try {
      summary = JSON.parse(row.summary_json);
    } catch {
      summary = null;
    }
    return { ...row, summary };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响只读结果
    }
  }
}

/**
 * 最近一个进行中的语义回合（可按工作区过滤）。
 * `summary.directory.name` 是回合目录的相对名称，绝对路径一律按天工目录现算。
 */
function findRunningSemanticRun(dataDir, { workspaceHash: hash = '' } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return null;
    const sql = "SELECT id, workspace_hash, started_ms, summary_json FROM evolve_runs " +
      "WHERE kind='semantic' AND status='running'" + (hash ? ' AND workspace_hash=?' : '') +
      ' ORDER BY id DESC LIMIT 1';
    const row = hash ? db.prepare(sql).get(String(hash)) : db.prepare(sql).get();
    if (!row) return null;
    let summary = null;
    try {
      summary = JSON.parse(row.summary_json);
    } catch {
      summary = null;
    }
    const name = textOf(summary?.directory?.name);
    if (!name || !RUN_DIR_NAME.test(name)) return null;
    return {
      runId: Number(row.id),
      workspaceHash: textOf(row.workspace_hash),
      startedMs: Math.max(0, Math.trunc(Number(row.started_ms) || 0)),
      runDir: roundDir(dataDir, name),
      dirName: name
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响只读结果
    }
  }
}

/**
 * 按回合目录名解析编号（H05 要求：编号从回合目录解析，读不懂就说读不懂）。
 * 目录名在库里唯一；查到多行视为读不懂，不取第一条猜。
 *
 * @param {{ dataDir?: string, runDir?: string }} [opts]
 * @returns {{ ok: boolean, runId: number, name: string, reason: string }}
 */
export function resolveRunIdFromRunDir({ dataDir, runDir } = {}) {
  const unresolved = { ok: false, runId: 0, name: '', reason: 'run_id_unresolved' };
  const dir = String(runDir || '');
  const name = dir ? basename(dir.replace(/[\\/]+$/, '')) : '';
  if (!dataDir || !name || !RUN_DIR_NAME.test(name)) return unresolved;
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return unresolved;
    const rows = db.prepare(
      "SELECT id FROM evolve_runs WHERE json_valid(summary_json) " +
      "AND json_extract(summary_json,'$.directory.name')=? ORDER BY id DESC"
    ).all(name);
    if (rows.length !== 1) return unresolved;
    const runId = Math.trunc(Number(rows[0].id));
    if (!Number.isSafeInteger(runId) || runId <= 0) return unresolved;
    return { ok: true, runId, name, reason: '' };
  } catch {
    return unresolved;
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响解析结果
    }
  }
}

// =============================================================================
// 回合状态：schema_meta 里的 dsh_semantic_round:<runId>（只放相对名称与计数，不放绝对路径）
// =============================================================================

function readRoundState(dataDir, runId) {
  try {
    const raw = readEvolutionMeta(STATE_KEY_PREFIX + String(runId), { dataDir });
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeRoundState(dataDir, state) {
  const runId = Math.trunc(Number(state && state.runId));
  if (!Number.isSafeInteger(runId) || runId <= 0) return false;
  const payload = JSON.stringify({ ...state, runId });
  const stored = writeEvolutionMeta(STATE_KEY_PREFIX + String(runId), payload, { dataDir });
  if (stored) writeEvolutionMeta(LAST_STATE_KEY, String(runId), { dataDir });
  return stored;
}

function readLastRoundState(dataDir) {
  const raw = textOf(readEvolutionMeta(LAST_STATE_KEY, { dataDir }));
  const runId = Math.trunc(Number(raw));
  if (!Number.isSafeInteger(runId) || runId <= 0) return null;
  return readRoundState(dataDir, runId);
}

function stateBrief(state) {
  if (!state) return null;
  return {
    runId: Math.trunc(Number(state.runId) || 0),
    status: textOf(state.status),
    reason: textOf(state.reason),
    engine: state.engine === 'injected' ? 'injected' : 'unavailable',
    accepted: Math.max(0, Math.trunc(Number(state.accepted) || 0)),
    deduplicated: Math.max(0, Math.trunc(Number(state.deduplicated) || 0)),
    rejected: Math.max(0, Math.trunc(Number(state.rejected) || 0)),
    startedMs: Math.max(0, Math.trunc(Number(state.startedMs) || 0)),
    finishedMs: Math.max(0, Math.trunc(Number(state.finishedMs) || 0)),
    attempts: Math.max(0, Math.trunc(Number(state.attempts) || 0)),
    review: state.reviewStatus && typeof state.reviewStatus === 'object' ? state.reviewStatus : null
  };
}

// =============================================================================
// 提示词：共享实现生成后，替换 DSH 无法执行的 CLI 命令
// =============================================================================

/**
 * 共享提示词构建器要求一个 CLI 路径（用于导入命令与规则来源核对）。
 * DSH 未打包 evolution CLI，这里只给一个可读的占位位置；对应命令行在返回前会被替换，
 * 不会作为可执行命令交给模型。
 */
function cliPlaceholder(dataDir) {
  return join(dataDir, 'dist', 'evolution-cli.mjs');
}

function dshHostNotes(runId) {
  return [
    '',
    '【DSH 宿主执行说明】',
    '- 本宿主不提供 evolution CLI：上面若仍出现 `node ... import-proposals` 一类命令，不得执行；DSH 的导入由宿主在回合结束后执行。',
    '- 写完 proposals.json 即停止：把结论回报给发起方；宿主用 ' + COMPLETE_ENTRY + ' 导入，不由你执行命令。',
    '- semantic 回合的审阅标记（scan.json 的 review）同样由宿主在导入成功后执行；不要自行执行 mark-reviewed。',
    '- 本宿主按 DSH 工具执行：子代理用 `subagent`（只读、轻量模型）或 `subagent_fork`（需要本会话上下文）代替 invoke_subagent；' +
      '模型用本会话可用模型，规则正文里的 gemini-4-neon-xhigh 与 flash 只在 Antigravity 有效。',
    '- 除 scan.json、evidence.json 与同目录 proposals.json 外不读写任何文件；找不到或写不出 proposals.json 时如实报告失败，不另造回合。',
    '- 本轮编号 runId=' + runId + '；提案文件必须是同目录的 proposals.json，UTF-8 无 BOM，runId 与编号一致。'
  ].join('\n');
}

/** 把共享提示词里的两条 CLI 命令换成宿主导入说明，并追加 DSH 执行说明。 */
export function applyDshPromptBinding(sharedPrompt, { runId } = {}) {
  const source = typeof sharedPrompt === 'string' ? sharedPrompt : '';
  if (!source) return '';
  const lines = source.split('\n').map((line) => {
    if (line.startsWith('- 导入命令：')) {
      return '- 导入：本宿主没有 evolution CLI，写完 proposals.json 后回报，由宿主用 ' + COMPLETE_ENTRY + ' 导入（不要执行命令行）。';
    }
    if (line.startsWith('- 审阅标记：')) {
      return '- 审阅标记：仅在导入成功后由宿主执行（本宿主没有 mark-reviewed 命令），模型不执行。';
    }
    return line;
  });
  return lines.join('\n') + '\n' + dshHostNotes(Math.trunc(Number(runId) || 0));
}

// =============================================================================
// 手动/执行器共用的创建入口
// =============================================================================

function workspaceOf(rawRoot) {
  const clean = textOf(rawRoot);
  if (!clean || !isAbsolute(clean.replace(/\\/g, '/'))) return { ok: false, reason: 'workspace_unavailable', error: '需要绝对路径的工作区根目录' };
  try {
    const root = normalizeWorkspaceRoot(clean, { collapseWorktree: true, requireExists: true });
    return { ok: true, root, hash: workspaceHash(root, { requireExists: true }) };
  } catch (error) {
    return { ok: false, reason: 'workspace_unavailable', error: errorText(error) };
  }
}

function closeStaleRound(dataDir, row, now) {
  try {
    const result = failEvolutionRun({ dataDir, runId: row.runId, reason: 'dsh_semantic_stale', now });
    return Boolean(result && result.ok);
  } catch {
    return false;
  }
}

function inboxSoftCapOf(runtime) {
  try {
    const switches = readEvolutionSwitches(runtime);
    return Math.max(20, Math.trunc(Number(switches.inboxSoftCap) || DEFAULT_INBOX_SOFT_CAP));
  } catch {
    return DEFAULT_INBOX_SOFT_CAP;
  }
}

function markFailed(dataDir, runId, reason, now) {
  try {
    failEvolutionRun({ dataDir, runId, reason, now });
  } catch {
    // 标记失败不改变调用方返回的结论，幂等窗口由进行中回合兜底
  }
}

function promptForExistingRound({ dataDir, runId, dirName: rawName, state }) {
  const dirName = textOf(rawName);
  if (!dirName || !RUN_DIR_NAME.test(dirName)) return { runDir: '', prompt: '', workspaceRoot: '' };
  const dir = roundDir(dataDir, dirName);
  let scan = null;
  try {
    scan = JSON.parse(readFileSync(join(dir, 'scan.json'), 'utf8'));
  } catch {
    scan = null;
  }
  const workspaceRoot = textOf(scan && scan.workspaceRoot);
  const sinceDays = normaliseSinceDays(state && state.sinceDays);
  const candidateRules = getEvolveRulesPath({ dataDir });
  const rulesPath = existsSync(candidateRules) ? candidateRules : '';
  const prompt = buildEvolveRoundPrompt({
    workspaceRoot,
    runDir: dir,
    cliPath: cliPlaceholder(dataDir),
    dataDir,
    sinceDays,
    rulesPath,
    kind: 'semantic',
    runId
  });
  return {
    runDir: dir,
    workspaceRoot,
    prompt: prompt ? applyDshPromptBinding(prompt, { runId }) : ''
  };
}

/**
 * 创建一轮语义提炼：导出证据 → 登记主题许可 → 解析 runId → 写入规则 → 生成提示词。
 *
 * 不执行模型、不导入报告；引擎由 `options.runAgent` 注入，缺省时仍返回提示词供手动入口使用。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ workspaceRoot?: string, kind?: 'semantic', sinceDays?: number, now?: number,
 *   runAgent?: Function, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, runId: number, runDir: string, prompt: string, rulesPath: string,
 *   engine: 'injected' | 'unavailable', reason: string, error?: string, recovery?: string }>}
 */
export async function createSemanticRound(runtime, options = {}) {
  const now = normaliseNow(options.now);
  const kind = options.kind === undefined ? 'semantic' : String(options.kind);
  const sinceDays = normaliseSinceDays(options.sinceDays);
  const executor = resolveSemanticExecutor(runtime, options);
  const engine = engineState(executor);
  const failure = (reason, extra = {}) => ({
    ok: false,
    runId: 0,
    runDir: '',
    prompt: '',
    rulesPath: '',
    engine,
    reason,
    ...extra
  });

  if (kind !== 'semantic') return failure('unsupported_kind', { error: 'DSH 本批只实现 semantic 回合' });

  let dataDir;
  try {
    dataDir = dataDirOf(runtime);
  } catch (error) {
    return failure('settings_unavailable', { error: errorText(error) });
  }

  const explicitRoot = textOf(options.workspaceRoot);
  const configuredRoot = (() => {
    if (explicitRoot) return explicitRoot;
    try {
      return typeof runtime.workspaceRoot === 'function' ? textOf(runtime.workspaceRoot()) : '';
    } catch {
      return '';
    }
  })();
  const workspace = workspaceOf(configuredRoot);
  if (!workspace.ok) return failure(workspace.reason, { error: workspace.error });
  if (unsafeRoundArgument(workspace.root)) {
    return failure('workspace_unsafe', { error: '工作区路径含疑似凭据或工具无法安全引用的字符' });
  }

  // 1) 进行中的回合优先：同一工作区 24 小时内不重复导出（结果不明的回合同样占位，直到补交或过期）。
  const running = findRunningSemanticRun(dataDir, { workspaceHash: workspace.hash });
  if (running) {
    const age = now - running.startedMs;
    if (running.startedMs > 0 && age > RUNNING_TTL_MS) {
      closeStaleRound(dataDir, running, now);
      const again = findRunningSemanticRun(dataDir, { workspaceHash: workspace.hash });
      if (again) {
        const rebuilt = promptForExistingRound({
          dataDir,
          runId: again.runId,
          dirName: again.dirName,
          state: readRoundState(dataDir, again.runId)
        });
        return failure('run_in_progress', {
          runId: again.runId,
          runDir: rebuilt.runDir,
          prompt: rebuilt.prompt,
          recovery: CHECK_RUN_FIRST
        });
      }
    } else {
      const rebuilt = promptForExistingRound({
        dataDir,
        runId: running.runId,
        dirName: running.dirName,
        state: readRoundState(dataDir, running.runId)
      });
      return failure('run_in_progress', {
        runId: running.runId,
        runDir: rebuilt.runDir,
        prompt: rebuilt.prompt,
        recovery: CHECK_RUN_FIRST
      });
    }
  }

  // 2) 导出本轮证据（只读 scan.json / evidence.json 的目录）
  const exported = exportEvolveRound({
    kind: 'semantic',
    dataDir,
    appDataDir: '',
    workspaceRoot: workspace.root,
    sinceDays,
    automatic: false,
    now
  });
  if (!exported || exported.ok !== true) {
    return failure('export_failed', { error: textOf(exported && exported.error) || '无法导出本轮证据' });
  }
  const runDirName = basename(String(exported.runDir || ''));
  if (!runDirName || !RUN_DIR_NAME.test(runDirName)) {
    return failure('export_failed', { error: '本轮目录名不符合约定' });
  }
  if (!Array.isArray(exported.topics) || exported.topics.length === 0) {
    return failure('no_topics', { runDir: exported.runDir });
  }

  // 3) 登记主题许可：导入时据此核对每题结论与提案范围
  const registered = startEvolutionRun({
    dataDir,
    kind: 'semantic',
    workspaceHash: workspace.hash,
    automatic: false,
    runDir: exported.runDir,
    topics: exported.topics,
    now
  });
  if (!registered || registered.ok !== true) {
    const reason = registered && registered.reason === 'active_run'
      ? 'run_in_progress'
      : registered && registered.reason === 'exclusive_lock' ? 'exclusive_lock' : 'register_failed';
    return failure(reason, {
      runDir: exported.runDir,
      error: textOf(registered && registered.error) || textOf(registered && registered.reason),
      ...(reason === 'run_in_progress' ? { runId: Math.trunc(Number(registered.runId) || 0), recovery: CHECK_RUN_FIRST } : {})
    });
  }

  // 4) 编号从回合目录解析，不采信任何猜测
  const resolved = resolveRunIdFromRunDir({ dataDir, runDir: exported.runDir });
  if (!resolved.ok) {
    const registeredId = Math.trunc(Number(registered.runId) || 0);
    if (Number.isSafeInteger(registeredId) && registeredId > 0) {
      markFailed(dataDir, registeredId, 'run_id_unresolved', now);
    }
    return failure('run_id_unresolved', {
      runDir: exported.runDir,
      recovery: CHECK_RUN_FIRST,
      error: '已登记的回合无法按目录名解析编号，已按失败关闭，不重复创建'
    });
  }
  const runId = resolved.runId;

  // 4b) 并发复核：共享的 startEvolutionRun 在没有 projectId 时不按工作区排他，
  //     两个进程同时创建可能都成功；这里以「最新的进行中回合」为准，落败的一方关闭自己。
  const winner = findRunningSemanticRun(dataDir, { workspaceHash: workspace.hash });
  if (winner && winner.runId !== runId) {
    markFailed(dataDir, runId, 'dsh_semantic_conflict', now);
    const rebuilt = promptForExistingRound({
      dataDir,
      runId: winner.runId,
      dirName: winner.dirName,
      state: readRoundState(dataDir, winner.runId)
    });
    return failure('run_in_progress', {
      runId: winner.runId,
      runDir: rebuilt.runDir,
      prompt: rebuilt.prompt,
      recovery: CHECK_RUN_FIRST,
      error: '同一工作区已有另一轮进行中的语义提炼，本轮已关闭'
    });
  }

  // 5) 提炼规则与提示词
  const rules = writeEvolveRules({ dataDir });
  if (!rules || rules.ok !== true || !rules.path) {
    markFailed(dataDir, runId, 'rules_unavailable', now);
    return failure('rules_unavailable', {
      runId,
      runDir: exported.runDir,
      error: textOf(rules && rules.error) || '无法安全写入提炼规则'
    });
  }
  const sharedPrompt = buildEvolveRoundPrompt({
    workspaceRoot: workspace.root,
    runDir: exported.runDir,
    cliPath: cliPlaceholder(dataDir),
    dataDir,
    sinceDays,
    rulesPath: rules.path,
    kind: 'semantic',
    runId
  });
  if (!sharedPrompt) {
    markFailed(dataDir, runId, 'prompt_unavailable', now);
    return failure('prompt_unavailable', {
      runId,
      runDir: exported.runDir,
      rulesPath: rules.path,
      error: '提示词生成被安全校验拒绝，请核对工作区、回合目录与数据目录路径'
    });
  }
  const prompt = applyDshPromptBinding(sharedPrompt, { runId });

  const state = {
    runId,
    dir: runDirName,
    kind: 'semantic',
    sinceDays,
    workspaceHash: workspace.hash,
    engine,
    status: 'running',
    startedMs: now,
    updatedMs: now,
    attempts: 0,
    reason: '',
    review: exported.review && typeof exported.review === 'object'
      ? {
        untilId: Math.trunc(Number(exported.review.untilId) || 0),
        cutoffTs: Math.trunc(Number(exported.review.cutoffTs) || 0),
        batchId: textOf(exported.review.batchId)
      }
      : null
  };
  writeRoundState(dataDir, state);

  return {
    ok: true,
    runId,
    runDir: exported.runDir,
    prompt,
    rulesPath: rules.path,
    engine,
    reason: '',
    kind: 'semantic',
    workspaceRoot: workspace.root,
    workspaceHash: workspace.hash,
    sinceDays,
    startedMs: now
  };
}

// =============================================================================
// 报告回收
// =============================================================================

function conversationIdOf(result) {
  const source = result && typeof result === 'object' ? result : {};
  const candidates = [source.conversationId, source.sessionId, source.session, source.conversation];
  for (const candidate of candidates) {
    const value = textOf(candidate);
    if (value) return value;
  }
  return '';
}

/** 只做「存在、UTF-8、可解析、字段齐、编号一致」的前置检查；审批级校验仍交给共享核心。 */
function readProposalsFile(file, runId) {
  let stat = null;
  try {
    stat = lstatSync(file, { throwIfNoEntry: false });
  } catch {
    stat = null;
  }
  if (!stat) return { kind: 'missing', reason: '本轮目录里没有 proposals.json' };
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    return { kind: 'invalid', reason: 'proposals.json 必须是普通文件（不能是链接或硬链接）' };
  }
  if (stat.size <= 0) return { kind: 'invalid', reason: 'proposals.json 是空文件' };
  if (stat.size > MAX_PROPOSAL_BYTES) return { kind: 'invalid', reason: 'proposals.json 超过 8 MiB 上限' };
  let buf;
  try {
    buf = readFileSync(file);
  } catch (error) {
    return { kind: 'unreadable', reason: 'proposals.json 读取失败：' + errorText(error) };
  }
  if (!buf || buf.length !== stat.size) return { kind: 'unreadable', reason: 'proposals.json 读取不完整' };
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { kind: 'invalid', reason: 'proposals.json 不能带 UTF-8 BOM' };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return { kind: 'invalid', reason: 'proposals.json 不是合法 UTF-8' };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'invalid', reason: 'proposals.json 不是合法 JSON' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'invalid', reason: 'proposals.json 顶层必须是对象' };
  }
  if (!Array.isArray(value.decisions) || !Array.isArray(value.proposals)) {
    return { kind: 'invalid', reason: 'proposals.json 必须包含 decisions 与 proposals 两个数组' };
  }
  if (typeof value.runId !== 'number' || value.runId !== runId) {
    return { kind: 'invalid', reason: 'proposals.json 的 runId 必须是本轮编号 ' + runId };
  }
  return { kind: 'ok', value };
}

function attachConversation({ dataDir, row, conversationId }) {
  const raw = textOf(conversationId);
  if (!raw) return { ok: true, attached: false };
  if (!validEvolutionConversationId(raw)) {
    return { ok: false, reason: 'conversation_invalid', error: '会话编号格式不符合约定' };
  }
  const current = textOf(row.conversation_id);
  if (current === raw) return { ok: true, attached: true };
  if (current && current !== raw) {
    return { ok: false, reason: 'conversation_mismatch', error: '本轮已绑定另一个会话，不改绑' };
  }
  const attached = attachEvolutionRun({ dataDir, runId: row.id, conversationId: raw });
  if (!attached || attached.ok !== true) {
    const reason = attached && attached.reason === 'invalid_conversation' ? 'conversation_invalid' : 'attach_failed';
    return { ok: false, reason, error: textOf(attached && attached.error) };
  }
  return { ok: true, attached: true };
}

function reviewTicketOf(dataDir, runDir, state) {
  const stored = state && state.review && typeof state.review === 'object' ? state.review : null;
  const pick = (source) => {
    const untilId = Math.trunc(Number(source && source.untilId) || 0);
    const cutoffTs = Math.trunc(Number(source && source.cutoffTs) || 0);
    const batchId = textOf(source && source.batchId);
    return untilId > 0 && cutoffTs > 0 && batchId ? { untilId, cutoffTs, batchId } : null;
  };
  const fromState = pick(stored);
  if (fromState) return fromState;
  try {
    const scan = JSON.parse(readFileSync(join(runDir, 'scan.json'), 'utf8'));
    return pick(scan && scan.review);
  } catch {
    return null;
  }
}

function workspaceRootOfScan(runDir) {
  try {
    const scan = JSON.parse(readFileSync(join(runDir, 'scan.json'), 'utf8'));
    return textOf(scan && scan.workspaceRoot);
  } catch {
    return '';
  }
}

/**
 * 导入成功后的收尾：在独占锁下按本轮审阅票据标记已审阅（与 AG 的 mark-reviewed 同一份实现）。
 * 票据缺失、线索已变化或取不到锁都只降级报告，不影响已完成的导入。
 */
function markReviewed({ dataDir, runDir, state, now }) {
  const ticket = reviewTicketOf(dataDir, runDir, state);
  if (!ticket) return { ok: false, skipped: true, reason: 'no_review_ticket' };
  const workspaceRoot = workspaceRootOfScan(runDir);
  if (!workspaceRoot) return { ok: false, skipped: true, reason: 'workspace_unavailable' };
  try {
    const summary = withExclusiveLock(
      () => markWorkspaceEvolveReviewed({
        dataDir,
        appDataDir: '',
        workspaceRoot,
        untilId: ticket.untilId,
        cutoffTs: ticket.cutoffTs,
        batchId: ticket.batchId,
        now
      }),
      { dataDir, now }
    );
    return {
      ok: true,
      marked: Math.max(0, Math.trunc(Number(summary && summary.marked) || 0)),
      source: textOf(summary && summary.source) || 'none',
      presentedSignals: Math.max(0, Math.trunc(Number(summary && summary.presentedSignals) || 0))
    };
  } catch (error) {
    return { ok: false, reason: 'mark_failed', error: errorText(error) };
  }
}

function importFailure(reason, error) {
  const code = textOf(reason) || 'import_failed';
  if (code === 'invalid_file') {
    return { reason: 'format_invalid', error: error || 'proposals.json 未通过受管文件校验', recovery: CHECK_RUN_FIRST };
  }
  if (code === 'not_attached') {
    return { reason: 'not_attached', error: error || '本轮尚未绑定模型会话，导入被拒绝', recovery: 'provide_conversation' };
  }
  if (code === 'exclusive_lock') {
    return { reason: 'exclusive_lock', error: error || '演进库正被其它任务占用', recovery: 'retry_later' };
  }
  if (code === 'result_conflict') {
    return { reason: 'result_conflict', error: error || '本轮已完成，结果不能再改', recovery: 'new_round' };
  }
  return { reason: code, error: error || '', recovery: CHECK_RUN_FIRST };
}

/**
 * 回收一轮语义提炼的结果：先核对本轮 proposals.json，再交给共享核心导入。
 *
 * 幂等：同一 runId 已导入完成时直接返回 `{ replayed:true }`，不读文件、不写库、不重复入箱。
 * 结果不明（文件缺失、无法解析、执行器抛错或超时）时不创建新回合，只把原因与恢复入口交给调用方。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ runId: number, result?: object, now?: number }} [options]
 * @returns {Promise<object>}
 */
export async function completeSemanticRound(runtime, { runId, result, now } = {}) {
  const at = normaliseNow(now);
  const id = Math.trunc(Number(runId));
  const rejected = (reason, extra = {}) => ({
    ok: false,
    runId: Number.isSafeInteger(id) && id > 0 ? id : 0,
    replayed: false,
    accepted: 0,
    deduplicated: 0,
    rejected: [],
    reason,
    ...extra
  });
  if (!Number.isSafeInteger(id) || id <= 0) {
    return rejected('invalid_run_id', { error: '缺少有效的回合编号 runId', recovery: CHECK_RUN_FIRST });
  }

  let dataDir;
  try {
    dataDir = dataDirOf(runtime);
  } catch (error) {
    return rejected('settings_unavailable', { error: errorText(error) });
  }

  const row = readRunRow(dataDir, id);
  if (!row) return rejected('run_not_found', { error: '未找到此提炼回合', recovery: CHECK_RUN_FIRST });
  if (row.kind !== 'semantic') {
    return rejected('run_kind_mismatch', { error: '此编号不是语义提炼回合', recovery: CHECK_RUN_FIRST });
  }

  const state = readRoundState(dataDir, id);

  // 已导入完成：不再读文件、不再写库，重复调用只回报重放。
  if (row.status === 'completed') {
    const brief = stateBrief(state);
    return {
      ok: true,
      runId: id,
      replayed: true,
      accepted: 0,
      deduplicated: 0,
      rejected: [],
      reason: 'already_imported',
      review: brief ? brief.review : null
    };
  }
  if (row.status !== 'running') {
    return rejected('run_closed', {
      error: '本轮已关闭（' + String(row.status) + '），不会再次导入',
      recovery: CHECK_RUN_FIRST
    });
  }

  const dirName = textOf(row.summary && row.summary.directory && row.summary.directory.name);
  if (!dirName || !RUN_DIR_NAME.test(dirName)) {
    return rejected('run_dir_unknown', { error: '回合记录里没有可用的目录名称', recovery: CHECK_RUN_FIRST });
  }
  const dir = roundDir(dataDir, dirName);
  const file = join(dir, 'proposals.json');

  // 先看文件：没有或读不懂就是「结果不明」，绝不因此新建回合。
  const proposals = readProposalsFile(file, id);
  if (proposals.kind !== 'ok') {
    const reason = proposals.kind === 'missing' || proposals.kind === 'unreadable' ? 'result_unknown' : 'format_invalid';
    const attempts = Math.max(0, Math.trunc(Number(state && state.attempts) || 0)) + 1;
    writeRoundState(dataDir, {
      ...(state || {}),
      runId: id,
      dir: dirName,
      kind: 'semantic',
      workspaceHash: textOf(row.workspace_hash),
      startedMs: Math.max(0, Math.trunc(Number(row.started_ms) || 0)),
      engine: state && state.engine === 'injected' ? 'injected' : 'unavailable',
      status: 'running',
      reason,
      attempts,
      updatedMs: at
    });
    return rejected(reason, {
      error: proposals.reason,
      runDir: dir,
      recovery: CHECK_RUN_FIRST,
      recoveryEntry: '先核对本回合目录与会话回报；补写合法 proposals.json 后再次调用 ' + COMPLETE_ENTRY + '。不要重新导出新回合。'
    });
  }

  // 绑定模型会话：共享核心要求每轮绑定独立创建的会话，缺绑定会拒绝导入。
  const attach = attachConversation({ dataDir, row, conversationId: conversationIdOf(result) });
  if (!attach.ok) {
    return rejected(attach.reason, {
      error: attach.error,
      runDir: dir,
      recovery: attach.reason === 'conversation_mismatch' ? CHECK_RUN_FIRST : 'provide_conversation',
      recoveryEntry: '在 report 里带上产出本轮的会话编号（conversationId），再调用 ' + COMPLETE_ENTRY + '。'
    });
  }

  const imported = importEvolutionReport({
    dataDir,
    runId: id,
    file,
    now: at,
    inboxSoftCap: inboxSoftCapOf(runtime),
    ...(textOf(row.workspace_hash) ? { workspaceHash: textOf(row.workspace_hash) } : {})
  });

  if (!imported || imported.ok !== true) {
    const mapped = importFailure(imported && imported.reason, textOf(imported && imported.error));
    writeRoundState(dataDir, {
      ...(state || {}),
      runId: id,
      dir: dirName,
      kind: 'semantic',
      workspaceHash: textOf(row.workspace_hash),
      startedMs: Math.max(0, Math.trunc(Number(row.started_ms) || 0)),
      engine: state && state.engine === 'injected' ? 'injected' : 'unavailable',
      status: 'running',
      reason: mapped.reason,
      attempts: Math.max(0, Math.trunc(Number(state && state.attempts) || 0)) + 1,
      updatedMs: at
    });
    return rejected(mapped.reason, {
      error: mapped.error,
      runDir: dir,
      recovery: mapped.recovery,
      ...(mapped.recovery === CHECK_RUN_FIRST
        ? { recoveryEntry: '核对 proposals.json 的主题、结论与提案下标后，按原许可重试 ' + COMPLETE_ENTRY + '。' }
        : {})
    });
  }

  const accepted = Math.max(0, Math.trunc(Number(imported.accepted) || 0));
  const deduplicated = Math.max(0, Math.trunc(Number(imported.deduplicated) || 0));
  const review = imported.replayed === true
    ? (stateBrief(state) || { review: null }).review
    : markReviewed({ dataDir, runDir: dir, state, now: at });

  writeRoundState(dataDir, {
    ...(state || {}),
    runId: id,
    dir: dirName,
    kind: 'semantic',
    workspaceHash: textOf(row.workspace_hash),
    startedMs: Math.max(0, Math.trunc(Number(row.started_ms) || 0)),
    engine: state && state.engine === 'injected' ? 'injected' : 'unavailable',
    status: 'imported',
    reason: 'imported',
    accepted,
    deduplicated,
    rejected: Array.isArray(imported.rejected) ? imported.rejected.length : 0,
    attempts: Math.max(0, Math.trunc(Number(state && state.attempts) || 0)) + 1,
    finishedMs: at,
    updatedMs: at,
    reviewStatus: review && review.ok
      ? { ok: true, marked: review.marked, source: review.source }
      : { ok: false, reason: textOf(review && review.reason) || '' }
  });

  return {
    ok: true,
    runId: id,
    replayed: imported.replayed === true,
    accepted,
    deduplicated,
    rejected: Array.isArray(imported.rejected) ? imported.rejected : [],
    reason: imported.replayed === true ? 'already_imported' : 'imported',
    ...(imported.replayed === true ? {} : { review })
  };
}

// =============================================================================
// 编排与状态
// =============================================================================

const EXECUTOR_TIMEOUT = Symbol('executor_timeout');

async function invokeExecutor(executor, request) {
  const timeoutMs = Math.max(0, Math.trunc(Number(request.timeoutMs) || 0));
  const run = Promise.resolve().then(() => executor({
    prompt: request.prompt,
    runDir: request.runDir,
    runId: request.runId,
    signal: request.signal,
    skipSelfEvolve: true
  }));
  // 超时后不再等待执行器；显式挂上拒绝处理，避免出现未处理的 Promise 拒绝。
  run.catch(() => {});
  if (timeoutMs <= 0) return await run;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(EXECUTOR_TIMEOUT), Math.max(1000, timeoutMs));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    const first = await Promise.race([run, timeout]);
    if (first === EXECUTOR_TIMEOUT) {
      throw Object.assign(new Error('执行器超时（' + timeoutMs + ' ms）'), { code: 'EXECUTOR_TIMEOUT' });
    }
    return first;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 编排一轮语义提炼：创建 → 执行（有引擎时）→ 导入。
 *
 * 禁止自我触发：本函数只在入口检查一次 `skipSelfEvolve`；向创建/执行传递的 options 里固定带
 * `skipSelfEvolve: true`，执行器拿到的请求同样带该标记，执行器不能再借这条链路起第二轮提炼。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ workspaceRoot?: string, sinceDays?: number, now?: number, runAgent?: Function, signal?: AbortSignal,
 *   dryRun?: boolean, timeoutMs?: number, skipSelfEvolve?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, stage: 'created' | 'executed' | 'imported' | 'failed', runId: number,
 *   accepted: number, deduplicated: number, reason: string }>}
 */
export async function runSemanticEvolution(runtime, options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  if (source.skipSelfEvolve === true) {
    return {
      ok: false,
      stage: 'failed',
      runId: 0,
      accepted: 0,
      deduplicated: 0,
      reason: 'self_evolve_blocked'
    };
  }
  const guarded = { ...source, skipSelfEvolve: true };
  const created = await createSemanticRound(runtime, guarded);
  if (!created.ok) {
    return {
      ok: false,
      stage: 'failed',
      runId: Math.trunc(Number(created.runId) || 0),
      accepted: 0,
      deduplicated: 0,
      reason: created.reason || 'create_failed',
      ...(created.prompt ? { prompt: created.prompt } : {}),
      ...(created.runDir ? { runDir: created.runDir } : {}),
      ...(created.error ? { error: created.error } : {}),
      ...(created.recovery ? { recovery: created.recovery } : {})
    };
  }

  const base = {
    runId: created.runId,
    prompt: created.prompt,
    runDir: created.runDir,
    rulesPath: created.rulesPath,
    engine: created.engine
  };
  if (guarded.dryRun === true) {
    return { ...base, ok: true, stage: 'created', accepted: 0, deduplicated: 0, reason: 'dry_run' };
  }

  const executor = resolveSemanticExecutor(runtime, guarded);
  if (!executor) {
    // 没有引擎：保留回合与提示词，由手动入口把提示词交给用户；不导入、不占执行结果。
    return { ...base, ok: true, stage: 'created', accepted: 0, deduplicated: 0, reason: 'engine_unavailable' };
  }

  let execution = null;
  let executorError = '';
  try {
    execution = await invokeExecutor(executor, {
      prompt: created.prompt,
      runDir: created.runDir,
      runId: created.runId,
      signal: guarded.signal,
      timeoutMs: guarded.timeoutMs
    });
  } catch (error) {
    executorError = errorText(error);
    execution = { ok: false, error: executorError };
  }
  const executedOk = Boolean(execution && typeof execution === 'object' && execution.ok === true);
  if (!executedOk && !executorError) executorError = textOf(execution && execution.error) || '执行器未回报成功';

  const conversationId = conversationIdOf(execution);
  const completed = await completeSemanticRound(runtime, {
    runId: created.runId,
    now: guarded.now,
    result: {
      ...(execution && typeof execution === 'object' ? execution : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(executorError ? { error: executorError } : {})
    }
  });

  if (completed.ok) {
    return {
      ...base,
      ok: true,
      stage: 'imported',
      accepted: completed.accepted,
      deduplicated: completed.deduplicated,
      reason: completed.reason || 'imported',
      replayed: completed.replayed === true,
      ...(completed.review ? { review: completed.review } : {})
    };
  }
  const reason = completed.reason || (executedOk ? 'import_failed' : 'result_unknown');
  return {
    ...base,
    ok: false,
    stage: executedOk ? 'executed' : 'failed',
    accepted: 0,
    deduplicated: 0,
    reason,
    ...(completed.error || executorError ? { error: completed.error || executorError } : {}),
    recovery: completed.recovery || CHECK_RUN_FIRST,
    ...(completed.recoveryEntry ? { recoveryEntry: completed.recoveryEntry } : {})
  };
}

/**
 * 语义提炼状态：是否进行中、最近一次回合的结果、引擎是否已注入。
 *
 * @param {object} runtime 宿主运行时
 * @param {{ now?: number, runAgent?: Function }} [options]
 */
export function getSemanticStatus(runtime, options = {}) {
  const now = normaliseNow(options.now);
  const engine = engineState(resolveSemanticExecutor(runtime, options));
  let dataDir;
  try {
    dataDir = dataDirOf(runtime);
  } catch (error) {
    return {
      ok: false,
      supported: false,
      engine,
      inProgress: false,
      runId: 0,
      runDir: '',
      startedMs: 0,
      stale: false,
      lastResult: null,
      reason: 'settings_unavailable',
      error: errorText(error),
      checkedAt: now
    };
  }

  const running = findRunningSemanticRun(dataDir, {});
  const last = readLastRoundState(dataDir);
  const stale = Boolean(running && running.startedMs > 0 && now - running.startedMs > RUNNING_TTL_MS);
  return {
    ok: true,
    supported: true,
    engine,
    inProgress: Boolean(running),
    runId: running ? running.runId : 0,
    runDir: running ? running.runDir : '',
    startedMs: running ? running.startedMs : 0,
    stale,
    lastResult: stateBrief(last),
    reason: running ? '' : last ? '' : 'no_round_yet',
    checkedAt: now
  };
}
