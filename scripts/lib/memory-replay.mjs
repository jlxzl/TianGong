/**
 * 天工（TianGong）记忆送达与「记一下」回放（W1 验收③④，开发与验收工具，不随插件分发）
 * - 样本只留在本机，路径由命令行传入；AG 会话 transcript 与会话摘要库只读
 * - ③ 复发回放：主会话开始晚于记忆采纳时间的按开局补注（首轮补注里有该记忆）验收，早于采纳时间（或采纳时间未知）的
 *   只按出错前已触发的情境提醒验收；出错那一步用与线上 collectLastStepCommandErrors 相同的判定定位；
 *   蜂群 worker 不触发钩子，按父会话采纳后每次 swarm(add) 派出的每个 worker 自己那份改写结果都包含该记忆、且本 worker
 *   的派工早于首次复发验收。worker 名取线上派工补注写下的送达记账（与 computeDispatchBriefRewrite 同一套命名：任务对象
 *   带 name 的用它，否则 `<name>-<序号>`），批量派工（tasks、n）逐个 worker 核对
 * - ④「记一下」回放：每个会话用全新的采集状态调 extractTranscriptFrictionSignals，按时间把样本对齐到线索（同一会话多次
 *   「记一下」各自对齐）；当轮记下的只取本轮（与采集器同一口径：到下一条用户消息或 10 分钟无新活动为止）明确成功的
 *   memory_save / memory_update 入参与回执核对去向，并输出原话按兜底补记规则归入的类别供人工对照 §2.5；没记下的经线上同一套
 *   createFallbackMemoryProposals 写进临时库的收件箱，按入库结果判定
 * - 送达判断直接调用线上同一套 Hook 函数（evaluateMemoryDeliveryPreInvocation / applyMemoryDeliveryPreToolUse）
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { readConversationSummaries } from '../../src/core/antigravity-db.mjs';
import { listInboxProposals, listRecordedWorkspaceMetas, searchMemories } from '../../src/core/evolution-store.mjs';
import { createFallbackMemoryProposals, extractToolCallsFromEntry, extractTranscriptFrictionSignals, parseTranscriptLine, pendingToolBatch, readConversationWorkspaceScopes } from '../../src/core/friction-collector.mjs';
import { getPendingSignalsPath } from '../../src/core/friction-log.mjs';
import { isSafeConversationId, unwrapJsonString } from '../../src/core/insights-contract.mjs';
import { estimateInjectionTokens } from '../../src/core/memory-delivery-format.mjs';
import { buildIntentProposal, cleanUserInputText, intentTurnKey, quoteForEvidence } from '../../src/core/memory-intent.mjs';
import { MEMORY_ROUTES, routeMemorySaveInput, validateMemoryPatch, validateMemorySaveInput } from '../../src/core/memory-routing.mjs';
import { redactCredentialsDeep } from '../../src/core/privacy-redact.mjs';
import { isManagedHomePath } from '../../src/core/tiangong-home.mjs';
import { workspaceHash as computeWorkspaceHash } from '../../src/core/workspace-key.mjs';
import {
  applyMemoryDeliveryPreToolUse,
  collectLastStepCommandErrors,
  evaluateMemoryDeliveryPreInvocation
} from '../../src/modules/quota-guard/memory-delivery.mjs';

const ID_MARK = (id) => new RegExp(`(^|[^0-9])#${id} \\[`);
/** ④ 样本时间与线索时间对齐的容差 */
const INTENT_ALIGN_TOLERANCE_MS = 2 * 60 * 1000;
const FAILURE_ALIGN_TOLERANCE_MS = 5000;


function readJsonl(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const out = [];
  const lines = readFileSync(filePath, 'utf8').split('\n');
  for (const [i, line] of lines.entries()) {
    const entry = parseTranscriptLine(line, i < lines.length - 1);
    if (entry) out.push(entry);
  }
  return out;
}

export function transcriptPaths(appDataDir, conversationId) {
  const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  return { full: join(dir, 'transcript_full.jsonl'), plain: join(dir, 'transcript.jsonl') };
}

function parseArgs(raw) {
  let args = raw;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return {};
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = unwrapJsonString(v);
  return out;
}

/**
 * 条目时间（与采集器同一取法：数值 ts，其次 created_at、timestamp；都没有返回 0）
 */
function entryTs(entry) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) return Math.trunc(entry.ts);
  const ms = Date.parse(String(entry?.created_at || entry?.timestamp || ''));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * 解析会话所在工作区根目录：优先会话摘要库记录的工作区，哈希与样本一致时采用
 */
export function resolveWorkspaceRootFor(summary, expectedHash) {
  for (const ws of Array.isArray(summary?.workspaces) ? summary.workspaces : []) {
    const p = String(ws?.path || '').trim();
    if (!p) continue;
    try {
      if (!expectedHash || computeWorkspaceHash(p, { requireExists: false }) === expectedHash) return p;
    } catch {
      // 忽略无法归一化的路径
    }
  }
  return '';
}

/**
 * 是否为一次命令失败的输出：与线上情境提醒（collectLastStepCommandErrors）同一套判定——去掉时间头后以
 * 「Command exited with code N（N≠0）」开头且含错误特征；读文件等工具输出里夹带的同样文字不算
 */
export function isCommandFailureEntry(entry) {
  if (String(entry?.type || '').toUpperCase() !== 'GENERIC' || typeof entry.content !== 'string') return false;
  return collectLastStepCommandErrors([entry]).length > 0;
}

/** 先按调用编号或同批顺序建立真实命令失败列表，成功和非命令结果也各占自己的位置。 */
function commandFailures(entries) {
  const failures = [];
  let batch = pendingToolBatch([]);
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const type = String(e?.type || '').toUpperCase();
    if (type === 'TRANSCRIPT_GAP') batch.discardUnnumbered();
    if (isExplicitUserInput(e)) batch = pendingToolBatch([]);
    if (type === 'PLANNER_RESPONSE') {
      const calls = extractToolCallsFromEntry(e);
      if (calls.length) batch = pendingToolBatch(calls);
      continue;
    }
    if (type !== 'GENERIC') continue;
    const call = batch.take(e);
    if (call?.kind === 'command' && entryTs(e) && isCommandFailureEntry(e)) {
      failures.push({ index: i, ts: entryTs(e), command: call.command.replace(/\s+/g, ' ').trim() });
    }
  }
  return failures;
}

/** 样本命令可能截断。优先认领时间最近的记录，禁止两个事件认领同一条或用远处的重试替代首次失败。 */
function alignFailureIndices(entries, events) {
  const candidates = commandFailures(entries);
  const matches = [];
  const indices = events.map(() => -1);
  events.forEach((event, row) => {
    const target = Date.parse(String(event?.at || ''));
    if (!Number.isFinite(target)) return;
    const prefix = String(event?.command || '').replace(/\s+/g, ' ').trim();
    for (const { index, ts, command } of candidates) {
      const gap = Math.abs(ts - target);
      if (gap > FAILURE_ALIGN_TOLERANCE_MS) continue;
      if (!command.startsWith(prefix) && !prefix.startsWith(command)) continue;
      matches.push({ row, index, gap });
    }
  });
  const used = new Set();
  for (const { row, index } of matches.sort((a, b) => a.gap - b.gap)) {
    if (indices[row] >= 0 || used.has(index)) continue;
    indices[row] = index;
    used.add(index);
  }
  return indices;
}

export function locateFailureIndex(entries, event) {
  return alignFailureIndices(entries, [event])[0];
}

function firstEntryTs(entries) {
  for (const e of entries) {
    const ts = entryTs(e);
    if (ts > 0) return ts;
  }
  return 0;
}

/**
 * 按顺序交给线上钩子。临时文件只追加已走过的脱敏前缀，不能让钩子提前看见失败或后续的用户输入。
 * 同批工具返回全部到齐后才有下一次模型调用，不能把这一批的报错提醒算在同批另一次失败之前。
 */
function replayMainTimeline({ entries, convEvents, base, ctx, mark, adoptedAt, startedAfterAdoption }) {
  const indices = alignFailureIndices(entries, convEvents);
  const last = indices.reduce((max, i) => Math.max(max, i), -1);
  let startIndex = -1;
  const fired = new Set();
  let startText = '';
  let lastUserInput = '';
  let firstReminder = Infinity;
  let invocationNum = 0;
  mkdirSync(ctx.scratchDir, { recursive: true });
  const dir = mkdtempSync(join(ctx.scratchDir, 'main-'));
  const transcriptPath = join(dir, 'prefix.jsonl');
  const typeOf = (entry) => String(entry?.type || '').toUpperCase();
  const invoke = (index, initial) => {
    const res = evaluateMemoryDeliveryPreInvocation({
      ...base, transcriptPath, lastUserInput, invocationNum, initialNumSteps: initial ? 1 : Math.max(4, index)
    }, ctx, { nowPerf: () => 0 });
    for (const step of res.injectSteps || []) {
      const text = step.systemMessage.systemMessage;
      if (text.startsWith('【天工记忆索引】')) {
        startText = text;
        startIndex = index;
      } else if (mark.test(text)) {
        fired.add(index);
        firstReminder = Math.min(firstReminder, index);
      }
    }
    invocationNum++;
  };
  try {
    let firstTurn = true;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const type = typeOf(entry);
      const eligible = !adoptedAt || entryTs(entry) > adoptedAt;
      if (isExplicitUserInput(entry)) lastUserInput = cleanUserInputText(entry.content);
      if (eligible) {
        // 缺时间的记录不能证明已采纳。仅保留钩子读取的字段，绝不使用样本编号拼接落盘路径。
        const safe = redactCredentialsDeep({ type, content: entry.content, tool_calls: entry.tool_calls }).value;
        appendFileSync(transcriptPath, JSON.stringify(safe) + '\n', 'utf8');
        if (type === 'USER_INPUT' && isExplicitUserInput(entry)) {
          invocationNum = 0;
          invoke(i, firstTurn && startedAfterAdoption);
          firstTurn = false;
        } else if (type === 'PLANNER_RESPONSE') {
          for (const tc of Array.isArray(entry.tool_calls) ? entry.tool_calls : []) {
            if (!['run_command', 'edit_file', 'write_file'].includes(tc?.name)) continue;
            const res = applyMemoryDeliveryPreToolUse({
              ...base, transcriptPath, lastUserInput, toolCall: { name: tc.name, args: parseArgs(tc.args ?? tc.arguments) }
            }, ctx);
            if (res?.decision === 'deny' && mark.test(res.reason)) firstReminder = Math.min(firstReminder, i);
          }
        } else if (type === 'GENERIC' && typeOf(entries[i + 1]) !== 'GENERIC') {
          invocationNum = Math.max(1, invocationNum);
          invoke(i, false);
        }
      }
      if (i >= last && (last >= 0 || !firstTurn) && typeOf(entries[i + 1]) !== 'GENERIC') break;
    }
  } finally {
    if (existsSync(transcriptPath)) unlinkSync(transcriptPath);
    rmdirSync(dir);
  }
  const reminders = convEvents.map((ev, i) => {
    // 同批提醒只记一次。报错输出后还有其他工具返回时，以整批末尾的钩子结果为准。
    let end = indices[i];
    while (end >= 0 && typeOf(entries[end + 1]) === 'GENERIC') end++;
    return { signalId: ev.signalId, category: ev.category, located: end >= 0, fired: fired.delete(end) };
  });
  const startIncludes = mark.test(startText);
  const covered = indices.map((idx, i) => {
    const at = Date.parse(convEvents[i].at);
    const before = Math.min(at, idx >= 0 ? entryTs(entries[idx]) : Infinity);
    if (startedAfterAdoption && startIncludes && (idx < 0 || startIndex < idx) && entryTs(entries[startIndex]) < before) return true;
    const sent = entryTs(entries[firstReminder]);
    return idx >= 0 && firstReminder < idx && sent > adoptedAt && sent < before;
  });
  return { startText, startIncludes, reminders, covered };
}

function listSwarmAddCalls(entries) {
  const calls = [];
  for (const e of entries) {
    if (String(e?.type || '').toUpperCase() !== 'PLANNER_RESPONSE' || !Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls) {
      if (String(tc?.name || '').toLowerCase() !== 'swarm') continue;
      const args = parseArgs(tc.args ?? tc.arguments);
      if (String(args.action || '').toLowerCase() !== 'add') continue;
      calls.push({ ts: entryTs(e), stepIndex: e.step_index, args });
    }
  }
  return calls;
}

function fileSizeOf(filePath) {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * 读出待归并线索队列在 offset 之后新追加的记录（队列被截短时从头读）
 */
function readAppendedSignals(filePath, offset) {
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch {
    return [];
  }
  const out = [];
  for (const line of buf.subarray(buf.length >= offset ? offset : 0).toString('utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // 跳过截断行
    }
  }
  return out;
}

/**
 * 回放父会话的一次 swarm(add)：调用线上 applyMemoryDeliveryPreToolUse 改写派工参数，再从它写下的送达记账
 * （channel 为 dispatch_brief，每个收到补注的 worker 一条，worker 名由线上 computeDispatchBriefRewrite 给出）展开本次
 * 派出的 worker，逐个核对它自己那份改写结果：送达记账里的记忆编号含该记忆，且它自己的 brief（各带 brief 的任务按顺序
 * 对应改写过的任务，共用顶层 brief 的用顶层 brief）里有这条记忆。
 * 返回 { ts, included（本次派出的每个 worker 都带上了）, workers: [{ name, included, appendedTokens }], namedInArgs }
 */
function replaySwarmAdd(call, { parentId, parentWsRoot, ctx, mark, memoryId }) {
  const pendingPath = getPendingSignalsPath(ctx.dataDir);
  const offset = fileSizeOf(pendingPath);
  const res = applyMemoryDeliveryPreToolUse({
    conversationId: parentId,
    rootConversationId: parentId,
    workspacePaths: parentWsRoot ? [parentWsRoot] : [],
    lastUserInput: '',
    toolCall: { name: 'swarm', args: call.args }
  }, ctx, {});
  const deliveries = readAppendedSignals(pendingPath, offset).filter((s) => s?.signalType === 'memory_delivery'
    && s.payload?.channel === 'dispatch_brief'
    && String(s.payload?.parentConversationId || '') === parentId);
  const overwrite = res?.overwrite && typeof res.overwrite === 'object' ? res.overwrite : {};
  const origTasks = Array.isArray(call.args.tasks) ? call.args.tasks : [];
  const newTasks = Array.isArray(overwrite.tasks) ? overwrite.tasks : null;
  const briefOf = (t) => (t && typeof t === 'object' ? String(t.brief ?? '') : '');
  // 各自带 brief 的批量形态：线上逐个任务改写，送达记账按任务顺序对应改写过的那些任务
  const own = newTasks
    ? newTasks.map((t, i) => ({ before: briefOf(origTasks[i]), after: briefOf(t) })).filter((x) => x.after !== x.before)
    : null;
  const sharedBefore = String(call.args.brief ?? '');
  const sharedAfter = String(overwrite.brief ?? '');
  const workers = deliveries.map((d, k) => {
    const text = own ? own[k] || { before: '', after: '' } : { before: sharedBefore, after: sharedAfter };
    // 线上改写是「原 brief 去尾部空白 + 空行 + 补注」，补注 token 只算追加的部分
    const prefix = text.before.trimEnd();
    const appended = text.after.startsWith(prefix) ? text.after.slice(prefix.length) : text.after;
    const ids = Array.isArray(d.payload?.ids) ? d.payload.ids.map(Number) : [];
    return {
      name: String(d.payload?.workerName || ''),
      included: ids.includes(Number(memoryId)) && mark.test(text.after),
      appendedTokens: appended ? estimateInjectionTokens(appended) : 0
    };
  });
  // 本次派出的每个 worker 都带上了：各带 brief 的形态要求改写后的每个任务都有这条记忆，共用顶层 brief 的要求顶层 brief 有
  const everyTaskHasIt = newTasks
    ? newTasks.length > 0 && newTasks.every((t) => mark.test(briefOf(t)))
    : mark.test(sharedAfter);
  const namedInArgs = [String(call.args.name || ''), ...origTasks.map((t) => (t && typeof t === 'object' ? String(t.name || '') : ''))]
    .map((n) => n.trim())
    .filter(Boolean);
  return { ts: call.ts, included: workers.length > 0 && everyTaskHasIt && workers.every((w) => w.included), workers, namedInArgs };
}

/**
 * ③ 复发回放。ctx：{ settings, dataDir（迁移后快照副本所在的插件数据目录）, appDataDir（AG 根目录，只读）, agConfigRoot?, scratchDir, now }
 * adoptedMs：记忆采纳（写入）时间，缺省取样本 sample.memory.createdMs；未知时不认开局补注、只认出错前的情境提醒
 */
export function replayRecurrenceDelivery({ sample, memoryId, ctx, adoptedMs = null }) {
  const events = Array.isArray(sample?.events) ? sample.events : [];
  const adoptedAt = Number(adoptedMs ?? sample?.memory?.createdMs) || 0;
  const byConv = new Map();
  for (const ev of events) {
    if (!byConv.has(ev.conversationId)) byConv.set(ev.conversationId, []);
    byConv.get(ev.conversationId).push(ev);
  }
  const convIds = Array.from(byConv.keys());
  const summaries = new Map(readConversationSummaries({ appDataDir: ctx.appDataDir, conversationIds: convIds }).map((s) => [s.conversationId, s]));
  const parentIds = Array.from(new Set(Array.from(summaries.values()).map((s) => s.parentConversationId).filter(Boolean)));
  for (const s of readConversationSummaries({ appDataDir: ctx.appDataDir, conversationIds: parentIds })) summaries.set(s.conversationId, s);
  const mark = ID_MARK(memoryId);
  const sessions = [];

  for (const [convId, convEvents] of byConv.entries()) {
    convEvents.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const wsHash = convEvents[0].workspaceHash;
    const summary = summaries.get(convId) || null;
    const isChild = convEvents[0].childSession === true;
    if (!isChild) {
      const entries = readJsonl(transcriptPaths(ctx.appDataDir, convId).full);
      const wsRoot = resolveWorkspaceRootFor(summary, wsHash);
      const base = { conversationId: convId, rootConversationId: convId, workspacePaths: wsRoot ? [wsRoot] : [] };
      const sessionStartMs = firstEntryTs(entries);
      // 会话开始晚于采纳时间，开局补注才可能带上这条记忆；否则只能靠出错前已触发的情境提醒
      const startedAfterAdoption = adoptedAt > 0 && sessionStartMs > 0 && sessionStartMs > adoptedAt;
      const { startText, startIncludes, reminders, covered } = replayMainTimeline({
        entries, convEvents, base, ctx, mark, adoptedAt, startedAfterAdoption
      });
      sessions.push({
        conversationId: convId,
        kind: 'main',
        workspaceHash: wsHash,
        workspaceResolved: Boolean(wsRoot),
        recurrences: convEvents.length,
        sessionStartMs,
        startedAfterAdoption,
        sessionStartIncludes: startIncludes,
        sessionStartLines: startText ? startText.split('\n').length - 1 : 0,
        sessionStartTokens: startText ? estimateInjectionTokens(startText) : 0,
        reminders,
        basis: startedAfterAdoption ? 'session_start' : 'reminders_only',
        coveredRecurrences: covered.filter(Boolean).length,
        pass: covered.length > 0 && covered.every(Boolean)
      });
      continue;
    }

    const parentId = String(summary?.parentConversationId || '');
    const parentSummary = summaries.get(parentId) || null;
    const parentEntries = parentId ? readJsonl(transcriptPaths(ctx.appDataDir, parentId).full) : [];
    const parentWsRoot = resolveWorkspaceRootFor(parentSummary, wsHash) || resolveWorkspaceRootFor(summary, wsHash);
    // 采纳之前的派工不可能带上这条记忆，不计入
    const adds = listSwarmAddCalls(parentEntries).filter((call) => !call.ts || call.ts > adoptedAt);
    const checks = adds.map((call) => replaySwarmAdd(call, { parentId, parentWsRoot, ctx, mark, memoryId }));
    const workerName = String(summary?.agentName || '');
    const sameName = (name) => Boolean(name) && name.toLowerCase() === workerName.toLowerCase();
    const eventTimes = convEvents.map((ev) => Date.parse(String(ev?.at || '')));
    const firstRecurrenceMs = eventTimes.every((ts) => ts > 0) ? Math.min(...eventTimes) : 0;
    // 本 worker 的派工：线上送达记账里有它名字的那几次 swarm(add)，各取它自己那份改写结果
    const ownCalls = checks
      .map((c) => ({ ts: c.ts, own: c.workers.filter((w) => sameName(w.name)) }))
      .filter((c) => c.own.length > 0);
    // 本 worker 的派工要早于它的首次复发，补注才来得及送到
    const ownBeforeRecurrence = ownCalls.filter((c) => adoptedAt > 0 && adoptedAt < c.ts && c.ts < firstRecurrenceMs);
    const ownIncluding = ownBeforeRecurrence.length > 0 && ownBeforeRecurrence.every((c) => c.own.every((w) => w.included));
    sessions.push({
      conversationId: convId,
      kind: 'worker',
      workspaceHash: wsHash,
      parentConversationId: parentId,
      workerName,
      recurrences: convEvents.length,
      parentSwarmAdds: checks.length,
      parentSwarmAddsIncluding: checks.filter((c) => c.included).length,
      parentDispatchedWorkers: checks.reduce((n, c) => n + c.workers.length, 0),
      ownDispatchFound: ownCalls.length > 0,
      // 派工参数里写着本 worker 的名字、线上却没有给它记下任何送达（没有改写）的次数：说明这次派工没带上任何记忆
      ownDispatchUndelivered: checks.filter((c) => c.namedInArgs.some(sameName) && !c.workers.some((w) => sameName(w.name))).length,
      ownDispatchBeforeRecurrence: ownBeforeRecurrence.length > 0,
      ownDispatchIncluding: ownIncluding,
      maxBriefTokens: checks.reduce((m, c) => Math.max(m, ...c.workers.map((w) => w.appendedTokens)), 0),
      dispatches: checks.map((c) => ({ ts: c.ts, included: c.included, workers: c.workers.map((w) => ({ name: w.name, included: w.included })) })),
      pass: checks.length > 0 && checks.every((c) => c.ts > adoptedAt && c.included) && ownIncluding
    });
  }
  const passed = sessions.filter((s) => s.pass).length;
  return {
    memoryId,
    adoptedMs: adoptedAt,
    totalEvents: events.length,
    sessions,
    passedSessions: passed,
    totalSessions: sessions.length,
    mainSessions: sessions.filter((s) => s.kind === 'main').length,
    workerSessions: sessions.filter((s) => s.kind === 'worker').length,
    allPassed: passed === sessions.length && sessions.length > 0
  };
}

function freshCollectorState() {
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
    evolveChecked: true,
    evolveExcluded: false,
    userTurns: 0,
    lastAssistantSummary: '',
    openIntent: null
  };
}

function isExplicitUserInput(entry) {
  if (String(entry?.type || '').toUpperCase() !== 'USER_INPUT') return false;
  const source = String(entry.source || '').toUpperCase();
  return !source || source === 'USER_EXPLICIT';
}

/**
 * 回放只在内存中记录本轮写入，直接复用采集器的显式输入、闲置收口与回执配对。
 */
export function findTurnMemoryWrites(entries, intentTs, turn = 1) {
  const writeTrace = new Map();
  extractTranscriptFrictionSignals(entries, freshCollectorState(), { writeTrace });
  return writeTrace.get(intentTurnKey(intentTs, turn)) || [];
}

function verifiedWriteRoute({ tool, status, args, receipt }) {
  if (status !== 'ok' || !receipt?.governance) return null;
  if (tool === 'memory_update') {
    const id = Number(args.id);
    if (!Number.isSafeInteger(id) || id <= 0 || !validateMemoryPatch(args).ok) return null;
    // 修订回放没有原库，严禁拿临时库恰好同号的记忆推断。项目回执带原编号，提案回执带提案编号。
    if (receipt.governance === 'immediate' ? receipt.id !== id : !(receipt.proposalId > 0)) return null;
    return { kind: 'memory_update', target: receipt.scope, governance: receipt.governance };
  }
  const validated = validateMemorySaveInput(args);
  if (!validated.ok) return null;
  const route = routeMemorySaveInput(validated.value);
  if (!route || route.governance !== receipt.governance || (receipt.scope && route.scope !== receipt.scope)) return null;
  if (route.scope !== 'global' && !validated.value.workspaceRoot) return null;
  return route;
}

/**
 * 把样本按时间对齐到采集器产出的记忆意图线索：取时间差最小、且在容差内的线索，每条线索只对齐一次
 * （同刻并列时以脱敏后的完整原话消歧，原话也相同时按记录顺序）
 */
export function alignIntentSignals(intents, signals, { toleranceMs = INTENT_ALIGN_TOLERANCE_MS } = {}) {
  const used = new Set();
  return intents.map((intent) => {
    const target = Date.parse(String(intent?.at || ''));
    const quote = quoteForEvidence(cleanUserInputText(intent?.text));
    let best = null;
    let bestGap = Infinity;
    for (const s of signals) {
      if (s.signalType !== 'memory_intent' || used.has(s)) continue;
      const gap = Number.isFinite(target) ? Math.abs(Number(s.ts) - target) : Infinity;
      const sameTimeMatch = best && s.ts === best.ts && quote && s.payload?.quote === quote && best.payload?.quote !== quote;
      if (gap <= toleranceMs && (gap < bestGap || sameTimeMatch)) {
        best = s;
        bestGap = gap;
      }
    }
    if (best) used.add(best);
    return best;
  });
}

/**
 * ④「记一下」回放：返回每条样本的识别、是否当轮记下与去向。dataDir 为临时插件数据目录：没记下的样本经线上同一套
 * createFallbackMemoryProposals 写进它的收件箱，按入库结果判定（新建或合并到已有待审提案都算进了收件箱）
 */
export function replayMemoryIntents({ sample, appDataDir, dataDir, now = Date.now() }) {
  if (!dataDir) throw new Error('replayMemoryIntents 需要临时插件数据目录 dataDir（兜底提案写进它的收件箱）');
  const intents = Array.isArray(sample?.intents) ? sample.intents : [];
  const byConv = new Map();
  intents.forEach((intent, index) => {
    if (!byConv.has(intent.conversationId)) byConv.set(intent.conversationId, []);
    byConv.get(intent.conversationId).push({ intent, index });
  });
  const scopes = readConversationWorkspaceScopes([...byConv.keys()], { appDataDir });
  const knownWorkspaces = listRecordedWorkspaceMetas({ dataDir });
  const results = new Array(intents.length);
  for (const [conversationId, items] of byConv.entries()) {
    const paths = transcriptPaths(appDataDir, conversationId);
    const read = (file) => isSafeConversationId(conversationId) && isManagedHomePath(appDataDir, file) ? readJsonl(file) : [];
    const plain = read(paths.plain);
    const entries = plain.length ? plain : read(paths.full);
    const { workspaceRoot: wsRoot, workspaceHash: wsHash, pending } = scopes.get(conversationId);
    const writeTrace = new Map();
    const signals = extractTranscriptFrictionSignals(entries, freshCollectorState(), { conversationId, workspaceHash: wsHash, now, writeTrace });
    const aligned = alignIntentSignals(items.map((x) => x.intent), signals);
    items.forEach(({ intent, index }, i) => {
      const hit = aligned[i];
      const row = { conversationId, at: intent.at, detected: Boolean(hit), signalTs: hit ? Number(hit.ts) : 0, saved: false, destination: '', inbox: '', pass: false };
      if (hit) {
        row.saved = hit.payload.saved === true;
        if (pending) {
          row.review = '会话摘要或工作区尚未确认';
          results[index] = row;
          return;
        }
        // 命令 cwd 是普通线索的参考，补记只认与线上相同的已确认工作区。
        hit.workspaceHash = wsHash;
        // 原话按兜底补记的同一套规则归入的 §2.5 类别（本轮写入落点 + 语气与内容），供人工对照去向
        const inferred = buildIntentProposal({
          conversationId,
          workspaceHash: hit.workspaceHash,
          workspaceRoot: wsRoot,
          knownWorkspaces,
          ts: Number(hit.ts) || 0,
          turn: hit.payload.turn,
          quote: String(hit.payload.quote || ''),
          writes: Array.isArray(hit.payload.writes) ? hit.payload.writes : []
        });
        const quoteRoute = inferred.evidence.route;
        row.quoteRoute = quoteRoute;
        row.quoteRouteLabel = MEMORY_ROUTES[quoteRoute]?.label || '';
        const writes = (writeTrace.get(intentTurnKey(hit.ts, hit.payload.turn)) || []).filter((w) => w.status !== 'failed');
        row.turnWrites = writes.map((w) => ({ tool: w.tool, status: w.status, ...(w.tool === 'memory_update' ? { id: Number(w.args.id) || 0 } : {}) }));
        if (row.saved) {
          const routes = writes.map(verifiedWriteRoute).filter(Boolean);
          row.destination = routes.map((r) => `${r.kind}:${r.target}:${r.governance}`).join('、');
          row.routeMatchesQuote = routes.some((r) => r.kind === quoteRoute || (r.kind === 'memory_update' && r.target === MEMORY_ROUTES[quoteRoute]?.scope));
          row.pass = routes.length > 0;
          if (!row.pass) row.review = '写入参数或回执无法核实';
        } else {
          const res = createFallbackMemoryProposals([hit], { dataDir, skipIfLocked: false, now, resolveWorkspaceRoot: () => wsRoot });
          const proposal = listInboxProposals({ dataDir, status: 'pending' }).find((p) => p.dedupeKey === inferred.dedupeKey) || null;
          row.inbox = res.created > 0 ? 'created' : (res.merged > 0 ? 'merged' : 'rejected');
          row.proposalId = proposal?.id || 0;
          row.destination = proposal ? `inbox:${proposal.targetKind}` : '';
          row.proposalRoute = String(proposal?.evidence?.route || '');
          if (proposal && (proposal.targetKind !== inferred.targetKind || proposal.workspaceHash !== inferred.workspaceHash ||
            row.proposalRoute !== quoteRoute)) row.review = '收件箱提案与本轮补记去向不符';
          // 无回执或超时：真实兜底入库仍须保留，但不能把未确认的写入自动判为验收通过。
          if (writes.some((w) => w.status === 'unknown')) row.review = '写入结果未确认';
          row.pass = Boolean(proposal) && !row.review;
        }
      }
      results[index] = row;
    });
  }
  const passed = results.filter((r) => r.pass).length;
  return { total: results.length, passed, allPassed: passed === results.length && results.length > 0, results };
}

/**
 * 默认域外（OOS）负样本集：覆盖生活闲聊、无关领域技术词与通用干扰查询，用于评估记忆召回误触发率（FPR）
 */
export const DEFAULT_OOS_NEGATIVE_SAMPLES = Object.freeze([
  Object.freeze({ query: 'best pizza restaurant downtown', note: '英文生活域外查询' }),
  Object.freeze({ query: '周末去哪家火锅店聚餐', note: '中文生活域外查询' }),
  Object.freeze({ query: 'kubernetes helm chart ingress controller', note: '无关云原生领域词' }),
  Object.freeze({ query: 'pytorch cuda tensor autograd backward', note: '无关深度学习框架词' }),
  Object.freeze({ query: '量子纠缠双缝干涉实验原理', note: '无关科普查询' }),
  Object.freeze({ query: 'flutter dart widget state management', note: '无关移动端框架词' }),
  Object.freeze({ query: 'blender subdivision surface modifier uv unwrap', note: '无关三维雕刻词' }),
  Object.freeze({ query: '如何制作手冲咖啡水温与研磨度', note: '中文无关步骤查询' })
]);

/**
 * ⑤ 域外（OOS）负样本误召回评测：直接调用线上 searchMemories，统计误命中条数与假阳性率（FPR）
 * @param {{ dataDir: string, workspaceHash?: string, samples?: Array<{ query: string, note?: string }>, maxFpr?: number, limit?: number }} params
 */
export function replayOosNegativeSamples({
  dataDir,
  workspaceHash = '',
  allWorkspaces = false,
  samples = DEFAULT_OOS_NEGATIVE_SAMPLES,
  maxFpr = 0,
  limit = 5
} = {}) {
  if (!dataDir) throw new Error('replayOosNegativeSamples 需要临时插件数据目录 dataDir');
  const threshold = Number(maxFpr);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`maxFpr 必须为 [0, 1] 区间内的合法数值，收到：${String(maxFpr)}`);
  }
  const list = Array.isArray(samples) && samples.length > 0 ? samples : DEFAULT_OOS_NEGATIVE_SAMPLES;
  const cleanWs = String(workspaceHash || '').trim();
  const effectiveAllWorkspaces = Boolean(allWorkspaces) || !cleanWs;
  const results = [];

  for (const item of list) {
    const query = String(item?.query || '').trim();
    if (!query) continue;
    const found = searchMemories({
      query,
      workspaceHash: cleanWs || undefined,
      allWorkspaces: effectiveAllWorkspaces,
      limit,
      dataDir
    });
    const hits = Array.isArray(found?.items) ? found.items : [];
    const falsePositive = hits.length > 0;
    results.push({
      query,
      note: String(item?.note || ''),
      hitCount: hits.length,
      hitIds: hits.map((h) => h.id),
      degradedLike: Boolean(found?.degradedLike),
      falsePositive,
      pass: !falsePositive
    });
  }

  const total = results.length;
  const falsePositives = results.filter((r) => r.falsePositive).length;
  const passed = total - falsePositives;
  const fpr = total > 0 ? falsePositives / total : 0;

  return {
    total,
    passed,
    falsePositives,
    fpr,
    maxFpr: threshold,
    allPassed: total > 0 && fpr <= threshold,
    results
  };
}
