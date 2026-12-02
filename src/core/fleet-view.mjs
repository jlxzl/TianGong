/**
 * 天工（TianGong）多 Agent 家族聚合器（零第三方依赖、全链路 Fail-Open）
 * - 以任意会话 ID 为锚点，沿 conversation_summaries.db 向上回溯至顶层 rootConversationId 并向下收集全部后代
 * - 合并各成员 conversations/<id>.db 实时模型、上下文水位、缓存命中率、估算费用与活跃时长
 * - 解析 Swarm plan.json（.system_generated/swarm/plan.json 与 swarm/plan.json）及普通子代理委派任务
 * - 按限额扫描家族成员 transcript.jsonl 提取跨 Agent 协作消息流、边拓扑与泳道时间跨度
 */

import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import {
  BUILTIN_SUBAGENT_NAMES,
  MONITOR_NAME_REGEX,
  NARRATOR_NAME_REGEX,
  getAntigravityRoot,
  isSwarmWorkerName,
  readConversationFamilySummaries,
  readConversationGenerations,
  readConversationSteps
} from './antigravity-db.mjs';
import { INSIGHTS_SCHEMA_VERSION, isSafeConversationId } from './insights-contract.mjs';
import {
  estimateUsageCostUsd,
  formatModelLabel,
  normalizeModelId
} from './models.mjs';
import { getStateKey } from './state.mjs';

const MAX_ANCESTOR_HOPS = 8;
const MAX_DESCENDANT_DEPTH = 6;
const MAX_MEMBER_DB_READS = 40;
const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const TRANSCRIPT_SLICE_BYTES = 256 * 1024;
const MAX_FLEET_MESSAGES = 300;
const MIN_DROP_CTX_TOKENS = 50_000;
const UNEXPECTED_DROP_MAX_IDLE_MINUTES = 15;

function createEmptyFleetResponse(anchorConversationId = '', rootConversationId = '') {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    anchorConversationId,
    rootConversationId,
    hasSwarmPlan: false,
    swarmPlanPath: '',
    summary: {
      totalMembers: 0,
      runningCount: 0,
      idleCount: 0,
      killedCount: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      avgCacheHitRatePct: null
    },
    members: [],
    edges: [],
    tasks: [],
    swimlanes: [],
    messages: []
  };
}

function truncateText(text, maxLen = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}...`;
}

function unwrapToolArg(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  const looksLikeJson =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed);
  if (!looksLikeJson) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function unwrapArgsObject(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    if (typeof rawArgs === 'string') {
      const parsed = unwrapToolArg(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return unwrapArgsObject(parsed);
      }
    }
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    out[k] = unwrapToolArg(v);
  }
  return out;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n;
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function parseTranscriptLines(rawText, dropFirstLine, dropLastLine) {
  if (!rawText) return [];
  let text = rawText.replace(/^\uFEFF/, '');
  if (dropFirstLine) {
    const firstNl = text.indexOf('\n');
    text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
  }
  if (dropLastLine) {
    const lastNl = text.lastIndexOf('\n');
    if (lastNl >= 0) {
      text = text.slice(0, lastNl);
    } else {
      text = '';
    }
  }
  if (!text) return [];
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // 单行损坏静默跳过
    }
  }
  return entries;
}

function readExactAt(fd, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, position + totalRead);
    if (n <= 0) break;
    totalRead += n;
  }
  return buf.subarray(0, totalRead);
}

/**
 * 带字节限额地读取会话 transcript.jsonl（超限文件仅取首尾片段防止卡顿）
 */
function readBoundedTranscriptEntries(conversationId, appDataDir) {
  if (!isSafeConversationId(conversationId)) return [];
  const transcriptPath = join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) return [];

  let fd = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const st = fstatSync(fd);
    if (!st.size) return [];

    if (st.size <= MAX_TRANSCRIPT_BYTES) {
      const chunk = readExactAt(fd, st.size, 0);
      return parseTranscriptLines(chunk.toString('utf8'), false, false);
    }

    const headChunk = readExactAt(fd, TRANSCRIPT_SLICE_BYTES, 0);
    const headEntries = parseTranscriptLines(
      headChunk.toString('utf8'),
      false,
      true
    );

    const tailOffset = Math.max(0, st.size - TRANSCRIPT_SLICE_BYTES);
    const tailChunk = readExactAt(fd, TRANSCRIPT_SLICE_BYTES, tailOffset);
    const tailEntries = parseTranscriptLines(
      tailChunk.toString('utf8'),
      tailOffset > 0,
      false
    );

    const seen = new Set();
    const merged = [];
    for (const entry of [...headEntries, ...tailEntries]) {
      const key = Number.isInteger(entry.step_index)
        ? `${entry.step_index}:${String(entry.type || '')}`
        : JSON.stringify([entry.type, entry.created_at, entry.tool_calls?.length || 0]);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
    return merged;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function loadStateCustomSubagentNames(conversationIds, { dataDir, now }) {
  const out = new Set();
  for (const id of conversationIds) {
    if (!isSafeConversationId(id)) continue;
    try {
      const record = getStateKey(`${id}::customSubagents`, { dataDir, now });
      if (Array.isArray(record?.types)) {
        for (const t of record.types) {
          const lower = String(t || '').trim().toLowerCase();
          if (lower && !BUILTIN_SUBAGENT_NAMES.has(lower)) {
            out.add(lower);
          }
        }
      }
    } catch {
      // Fail-Open：状态文件不可读时忽略
    }
  }
  return out;
}

function readSwarmPlan(rootConversationId, appDataDir) {
  if (!isSafeConversationId(rootConversationId)) {
    return { hasSwarmPlan: false, swarmPlanPath: '', plan: null };
  }
  const brainDir = join(getAntigravityRoot(appDataDir), 'brain', rootConversationId);
  const candidates = [
    join(brainDir, '.system_generated', 'swarm', 'plan.json'),
    join(brainDir, 'swarm', 'plan.json')
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const raw = readFileSyncWithRetry(candidate);
      if (raw === null) continue;
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          hasSwarmPlan: true,
          swarmPlanPath: candidate,
          plan: parsed
        };
      }
    } catch {
      // 单份 plan.json 损坏时继续探测备用路径
    }
  }
  return { hasSwarmPlan: false, swarmPlanPath: '', plan: null };
}

function isUserInputStep(stepType) {
  const s = String(stepType || '').trim();
  return s === '14' || /USER_INPUT/i.test(s);
}

function detectResetSignalForStepRange(transcriptEntries, prevStepIdx, curStepIdx) {
  if (!Array.isArray(transcriptEntries) || transcriptEntries.length === 0) return '';
  const minStep = Number.isInteger(prevStepIdx) ? prevStepIdx : -1;
  const maxStep = Number.isInteger(curStepIdx) ? curStepIdx : Infinity;
  for (const entry of transcriptEntries) {
    if (Number.isInteger(entry.step_index) && Number.isInteger(curStepIdx)) {
      if (entry.step_index <= minStep || entry.step_index > maxStep) continue;
    }
    const typeUpper = String(entry.type || '').toUpperCase();
    if (typeUpper === 'CHECKPOINT' || typeUpper === 'COMPACTION' || typeUpper === 'SUMMARY') {
      return 'compaction';
    }
    if (typeUpper === 'PLANNER_RESPONSE') continue;
    const bodyText = [entry.content, entry.text, entry.user_input, entry.message]
      .filter((v) => typeof v === 'string' && v)
      .join('\n');
    if (!bodyText) continue;
    if (/server restart|stopped due to server restart/i.test(bodyText)) return 'server_restart';
    if (/\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(bodyText)) {
      return 'compaction';
    }
    if (/<USER_SETTINGS_CHANGE>/i.test(bodyText)) return 'settings_change';
  }
  return '';
}

function computeMemberDbMetrics(rawNode, { appDataDir, transcriptEntries, readDb }) {
  const convId = rawNode.conversationId;
  const summarySteps = Math.max(0, Number(rawNode.stepCount) || 0);
  const summaryLastMs = rawNode.lastModifiedMs > 0 ? rawNode.lastModifiedMs : null;

  let generations = [];
  let steps = [];
  if (readDb && isSafeConversationId(convId)) {
    generations = readConversationGenerations(convId, { appDataDir });
    steps = readConversationSteps(convId, { appDataDir });
  }

  const stepTsMap = new Map();
  let userInputCount = 0;
  let stepDurationSum = 0;
  let hasStepDuration = false;
  let minTs = null;
  let maxTs = null;

  const trackTs = (ts) => {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      if (minTs === null || ts < minTs) minTs = ts;
      if (maxTs === null || ts > maxTs) maxTs = ts;
    }
  };

  for (const step of steps) {
    if (isUserInputStep(step.stepType)) userInputCount += 1;
    const t = step.timings || {};
    trackTs(t.createdMs);
    trackTs(t.viewableMs);
    trackTs(t.finishedMs);
    trackTs(t.completedMs);
    trackTs(step.timestampMs);
    if (Number.isInteger(step.idx) && typeof step.timestampMs === 'number' && step.timestampMs > 0) {
      stepTsMap.set(step.idx, step.timestampMs);
    }
    if (typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) && t.durationMs >= 0) {
      stepDurationSum += t.durationMs;
      hasStepDuration = true;
    }
  }

  for (const entry of transcriptEntries) {
    const ts = parseTimestampMs(entry.tsMs ?? entry.ts ?? entry.timestamp ?? entry.created_at ?? entry.createdAt);
    trackTs(ts);
  }

  let latestModelRaw = '';
  let latestNormalizedModel = '';
  let latestCtxGen = null;
  let sumProviderInput = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  let sumCostUsd = 0;
  let genDurationSum = 0;
  let unexpectedDrops = 0;
  const seenModels = new Map();
  let lastRequestMs = 0;

  for (const gen of generations) {
    if (gen.modelName || gen.normalizedModel) {
      latestModelRaw = gen.modelName || gen.normalizedModel;
      latestNormalizedModel = gen.normalizedModel || normalizeModelId(latestModelRaw);
    }
    if (gen.ctxTokens > 0 || gen.contextMaxTokens > 0 || gen.providerInputTokens !== null) {
      latestCtxGen = gen;
    }

    const uncached = Math.max(0, Number(gen.inputTokens) || 0);
    const cacheRead = Math.max(0, Number(gen.cacheReadTokens) || 0);
    const output = Math.max(0, Number(gen.outputTokens) || 0);
    const providerIn = gen.providerInputTokens !== null && gen.providerInputTokens !== undefined
      ? Math.max(0, Number(gen.providerInputTokens) || 0)
      : (uncached + cacheRead);

    sumProviderInput += providerIn;
    sumCacheRead += cacheRead;
    sumOutput += output;

    if (uncached > 0 || cacheRead > 0 || output > 0) {
      const cost = estimateUsageCostUsd({
        inputTokens: uncached,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        model: gen.modelName || gen.normalizedModel || ''
      });
      sumCostUsd += cost.totalUsd;
    }

    if (typeof gen.ttftMs === 'number' && Number.isFinite(gen.ttftMs) && gen.ttftMs > 0) {
      genDurationSum += gen.ttftMs;
    }
    if (typeof gen.streamingMs === 'number' && Number.isFinite(gen.streamingMs) && gen.streamingMs > 0) {
      genDurationSum += gen.streamingMs;
    }

    // 与 cache-monitor 同口径识别同模型短间隔突发掉缓存
    const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
    const maxStepIdx = stepIndices.length > 0 ? Math.max(...stepIndices) : null;
    const rowTs = (maxStepIdx !== null ? stepTsMap.get(maxStepIdx) : null) || lastRequestMs || summaryLastMs || 0;
    if (providerIn > 0) {
      const modelKey = gen.normalizedModel || normalizeModelId(gen.modelName) || String(gen.modelName || 'unknown').toLowerCase();
      const isFirstCall = gen.idx === 0 && seenModels.size === 0;
      const prevModel = seenModels.get(modelKey) || null;
      if (!isFirstCall && prevModel && providerIn >= MIN_DROP_CTX_TOKENS) {
        const isFullDrop = cacheRead === 0;
        const isSharpDrop = prevModel.lastCtxTokens >= MIN_DROP_CTX_TOKENS &&
          cacheRead < prevModel.lastCtxTokens * 0.7 &&
          (cacheRead / providerIn) < 0.25;
        if (isFullDrop || isSharpDrop) {
          const idleMinutes = prevModel.lastRequestMs && rowTs > 0
            ? Math.max(0, (rowTs - prevModel.lastRequestMs) / 60000)
            : Infinity;
          const resetReason = detectResetSignalForStepRange(
            transcriptEntries,
            prevModel.lastStepIdx,
            maxStepIdx
          );
          if (!resetReason && idleMinutes < UNEXPECTED_DROP_MAX_IDLE_MINUTES) {
            unexpectedDrops += 1;
          }
        }
      }
      if (rowTs > 0) lastRequestMs = Math.max(lastRequestMs, rowTs);
      seenModels.set(modelKey, {
        lastRequestMs: rowTs,
        lastCtxTokens: providerIn,
        lastStepIdx: maxStepIdx
      });
    }
  }

  const lastGen = generations.length > 0 ? generations[generations.length - 1] : null;
  const chosenGen = (lastGen && (lastGen.ctxTokens > 0 || lastGen.providerInputTokens !== null))
    ? lastGen
    : latestCtxGen;

  const ctxTokens = Math.max(0, Number(chosenGen?.ctxTokens) || 0);
  const contextMaxTokens = Math.max(0, Number(chosenGen?.contextMaxTokens) || 0);
  const contextFillPct = contextMaxTokens > 0
    ? Number(Math.min(100, Math.max(0, (ctxTokens / contextMaxTokens) * 100)).toFixed(1))
    : null;
  const cacheHitRatePct = sumProviderInput > 0
    ? Number(Math.min(100, Math.max(0, (sumCacheRead / sumProviderInput) * 100)).toFixed(1))
    : null;

  const model = latestNormalizedModel || latestModelRaw || '';
  const modelLabel = latestModelRaw ? (formatModelLabel(latestModelRaw) || latestModelRaw) : '';
  const stepsCount = steps.length > 0 ? steps.length : summarySteps;
  const turnsCount = userInputCount > 0 ? userInputCount : generations.length;
  const startedAtMs = minTs ?? summaryLastMs;
  const lastActiveMs = maxTs ?? summaryLastMs;
  const activeDurationMs = Math.round(hasStepDuration ? stepDurationSum : genDurationSum);

  return {
    model,
    modelLabel,
    stepsCount,
    turnsCount,
    ctxTokens,
    contextMaxTokens,
    contextFillPct,
    cacheHitRatePct,
    estimatedCostUsd: Number(sumCostUsd.toFixed(6)),
    unexpectedDrops,
    startedAtMs,
    lastActiveMs,
    activeDurationMs,
    totalTokens: sumProviderInput + sumOutput,
    sumProviderInput,
    sumCacheRead,
    stepTsMap
  };
}

function classifyMemberKind(node, rootConversationId, customSubagentNames) {
  const agentName = String(node.agentName || '').trim();
  const isRoot = node.conversationId === rootConversationId;
  if (isRoot) {
    if (!node.parentConversationId && agentName && BUILTIN_SUBAGENT_NAMES.has(agentName.toLowerCase())) {
      return 'subagent';
    }
    return 'root';
  }
  if (MONITOR_NAME_REGEX.test(agentName)) {
    return 'monitor';
  }
  if (NARRATOR_NAME_REGEX.test(agentName)) {
    return 'narrator';
  }
  if (isSwarmWorkerName(agentName, customSubagentNames)) {
    return 'swarm_worker';
  }
  return 'subagent';
}

function resolveMemberTarget(rawName, fromId, members, membersByName, rootId) {
  const clean = String(rawName || '').trim();
  if (!clean) return { toId: '', toName: '' };
  const lower = clean.toLowerCase();
  if (lower === 'all') {
    return { toId: '', toName: 'all' };
  }
  if (lower === 'coordinator') {
    const rootMember = members.find((m) => m.conversationId === rootId);
    return {
      toId: rootId,
      toName: rootMember?.displayName || 'coordinator'
    };
  }
  const candidates = membersByName.get(lower) || [];
  if (candidates.length > 0) {
    const childMatch = candidates.find((c) => c.parentConversationId === fromId) || candidates[0];
    return {
      toId: childMatch.conversationId,
      toName: childMatch.displayName || clean
    };
  }
  const idMatch = members.find((m) => m.conversationId === clean);
  if (idMatch) {
    return {
      toId: idMatch.conversationId,
      toName: idMatch.displayName || clean
    };
  }
  return { toId: '', toName: clean };
}

function extractCollaborationFromTranscripts(members, memberMetaById, rootId, now) {
  const membersByName = new Map();
  for (const m of members) {
    const key = String(m.agentName || '').trim().toLowerCase();
    if (!key) continue;
    if (!membersByName.has(key)) membersByName.set(key, []);
    membersByName.get(key).push(m);
  }

  const messages = [];
  const delegations = [];
  const doneSenders = new Set();

  for (let mIdx = 0; mIdx < members.length; mIdx++) {
    const member = members[mIdx];
    const meta = memberMetaById.get(member.conversationId);
    const entries = meta?.transcriptEntries || [];
    const stepTsMap = meta?.stepTsMap || new Map();
    const fromId = member.conversationId;
    const fromName = member.isRoot && !member.agentName ? 'coordinator' : member.displayName;
    const fallbackTs = member.lastActiveMs || member.startedAtMs || now;

    for (let eIdx = 0; eIdx < entries.length; eIdx++) {
      const entry = entries[eIdx];
      const stepIndex = Number.isInteger(entry.step_index) ? entry.step_index : null;
      const entryTs =
        parseTimestampMs(entry.tsMs ?? entry.ts ?? entry.timestamp ?? entry.created_at ?? entry.createdAt) ||
        (stepIndex !== null ? stepTsMap.get(stepIndex) : null) ||
        fallbackTs;
      const calls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls
        : (Array.isArray(entry.toolCalls) ? entry.toolCalls : []);

      for (let cIdx = 0; cIdx < calls.length; cIdx++) {
        const call = calls[cIdx];
        if (!call || typeof call !== 'object') continue;
        const toolName = String(call.name || '').trim().toLowerCase();
        const args = unwrapArgsObject(call.args ?? call.arguments ?? call.input);
        const msgId = `${fromId.slice(0, 8)}-${stepIndex ?? eIdx}-${cIdx}`;

        if (toolName === 'swarm') {
          const action = String(args.action || '').trim().toLowerCase();
          const rawTargetName = String(args.name || '').trim();
          const model = String(args.model || '').trim();
          const brief = String(args.brief || '').trim();
          if (action === 'add') {
            const tasksArr = Array.isArray(args.tasks) ? args.tasks : null;
            const nVal = Number(args.n);
            const batchCount = tasksArr?.length > 1
              ? tasksArr.length
              : (Number.isFinite(nVal) && nVal > 1 ? Math.floor(nVal) : 1);
            const lookupName = batchCount > 1 && rawTargetName ? `${rawTargetName}-1` : rawTargetName;
            const resolved = resolveMemberTarget(lookupName, fromId, members, membersByName, rootId);
            const toName = batchCount > 1
              ? `${rawTargetName || 'worker'} (x${batchCount})`
              : (resolved.toName || rawTargetName || 'worker');
            const toId = batchCount === 1 ? resolved.toId : '';
            messages.push({
              id: msgId,
              tsMs: entryTs,
              fromId,
              fromName,
              toId,
              toName,
              kind: 'swarm_add',
              summary: `派生 ${toName}${model ? ` [${model}]` : ''}${brief ? `：${truncateText(brief, 100)}` : ''}`,
              stepIndex
            });
          } else if (action === 'kill') {
            const resolved = resolveMemberTarget(rawTargetName, fromId, members, membersByName, rootId);
            messages.push({
              id: msgId,
              tsMs: entryTs,
              fromId,
              fromName,
              toId: resolved.toId,
              toName: resolved.toName || rawTargetName || 'worker',
              kind: 'status',
              summary: `退役成员 ${resolved.toName || rawTargetName || 'worker'}`,
              stepIndex
            });
          } else if (action === 'model') {
            const resolved = rawTargetName
              ? resolveMemberTarget(rawTargetName, fromId, members, membersByName, rootId)
              : { toId: fromId, toName: fromName };
            messages.push({
              id: msgId,
              tsMs: entryTs,
              fromId,
              fromName,
              toId: resolved.toId,
              toName: resolved.toName || rawTargetName || fromName,
              kind: 'status',
              summary: `切换 ${resolved.toName || fromName} 模型为 ${model || '默认'}`,
              stepIndex
            });
          }
          continue;
        }

        if (toolName === 'post_message') {
          const text = String(args.text || args.message || '').trim();
          const mentionMatches = [...text.matchAll(/@([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
          let targetInfo = { toId: '', toName: 'board' };
          for (const mention of mentionMatches) {
            if (mention.toLowerCase() === String(member.agentName || '').toLowerCase()) continue;
            const resolved = resolveMemberTarget(mention, fromId, members, membersByName, rootId);
            if (resolved.toId || resolved.toName === 'all') {
              targetInfo = resolved;
              break;
            }
            if (targetInfo.toName === 'board') {
              targetInfo = resolved;
            }
          }
          if (!member.isRoot && /^@?coordinator\b/i.test(text) && !targetInfo.toId) {
            targetInfo = resolveMemberTarget('coordinator', fromId, members, membersByName, rootId);
          }
          if (/\[done\]/i.test(text) && member.agentName) {
            doneSenders.add(member.agentName.toLowerCase());
          }
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: targetInfo.toId,
            toName: targetInfo.toName || 'board',
            kind: 'swarm_post',
            summary: truncateText(text, 180) || '发送公告板消息',
            stepIndex
          });
          continue;
        }

        if (toolName === 'invoke_subagent') {
          const typeName = String(args.TypeName ?? args.typeName ?? '').trim();
          const role = String(args.Role ?? args.role ?? '').trim();
          const model = String(args.Model ?? args.model ?? '').trim();
          const prompt = String(args.Prompt ?? args.prompt ?? '').trim();
          const resolved = resolveMemberTarget(typeName, fromId, members, membersByName, rootId);
          const toName = resolved.toName || typeName || role || 'subagent';
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: resolved.toId,
            toName,
            kind: 'invoke_subagent',
            summary: `委派 ${toName}${role && role !== toName ? ` (${role})` : ''}${model ? ` [${model}]` : ''}${prompt ? `：${truncateText(prompt, 100)}` : ''}`,
            stepIndex
          });
          delegations.push({
            id: `delegation-${msgId}`,
            tool: 'invoke_subagent',
            parentId: fromId,
            parentName: fromName,
            typeName,
            role,
            prompt,
            matchedId: resolved.toId,
            used: false
          });
          continue;
        }

        if (toolName === 'send_message') {
          const rawTarget = String(
            args.conversationId ?? args.ConversationId ?? args.target ?? args.Target ?? args.agentId ?? args.id ?? args.to ?? ''
          ).trim();
          const text = String(
            args.message ?? args.Message ?? args.text ?? args.Text ?? args.content ?? args.Content ?? args.prompt ?? args.Prompt ?? ''
          ).trim();
          const resolved = resolveMemberTarget(rawTarget, fromId, members, membersByName, rootId);
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: resolved.toId,
            toName: resolved.toName || rawTarget || 'subagent',
            kind: 'send_message',
            summary: truncateText(text, 180) || `向 ${resolved.toName || rawTarget || 'subagent'} 发送消息`,
            stepIndex
          });
          continue;
        }

        if (toolName === 'run_workflow') {
          const desc = String(args.Description ?? args.description ?? '').trim();
          messages.push({
            id: msgId,
            tsMs: entryTs,
            fromId,
            fromName,
            toId: '',
            toName: desc || 'workflow',
            kind: 'invoke_subagent',
            summary: `启动工作流${desc ? `：${truncateText(desc, 120)}` : ''}`,
            stepIndex
          });
          delegations.push({
            id: `workflow-${msgId}`,
            tool: 'run_workflow',
            parentId: fromId,
            parentName: fromName,
            typeName: 'workflow',
            role: desc || '批量工作流',
            prompt: desc,
            matchedId: '',
            used: false
          });
        }
      }
    }
  }

  messages.sort((a, b) => {
    if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
    const sa = a.stepIndex ?? 0;
    const sb = b.stepIndex ?? 0;
    if (sa !== sb) return sa - sb;
    return a.id.localeCompare(b.id);
  });

  const cappedMessages = messages.length > MAX_FLEET_MESSAGES
    ? messages.slice(-MAX_FLEET_MESSAGES)
    : messages;

  return {
    messages: cappedMessages,
    delegations,
    doneSenders
  };
}

function buildFleetEdges(members, messages) {
  const memberIds = new Set(members.map((m) => m.conversationId));
  const edges = [];

  for (const m of members) {
    if (m.isRoot) continue;
    if (!m.parentConversationId || m.conversationId === m.parentConversationId) continue;
    if (!memberIds.has(m.parentConversationId)) continue;
    let label = 'subagent';
    if (m.kind === 'monitor') label = 'monitor';
    else if (m.kind === 'narrator') label = 'narrator';
    else if (m.kind === 'swarm_worker') label = 'swarm';
    edges.push({
      fromId: m.parentConversationId,
      toId: m.conversationId,
      kind: 'spawn',
      label,
      count: 1
    });
  }

  const msgCounts = new Map();
  for (const msg of messages) {
    if (msg.kind !== 'swarm_post' && msg.kind !== 'send_message') continue;
    if (!msg.fromId || !msg.toId || msg.fromId === msg.toId) continue;
    if (!memberIds.has(msg.fromId) || !memberIds.has(msg.toId)) continue;
    const pairKey = `${msg.fromId}=>${msg.toId}`;
    const prev = msgCounts.get(pairKey) || { fromId: msg.fromId, toId: msg.toId, count: 0 };
    prev.count += 1;
    msgCounts.set(pairKey, prev);
  }

  for (const entry of msgCounts.values()) {
    edges.push({
      fromId: entry.fromId,
      toId: entry.toId,
      kind: 'message',
      label: `${entry.count} 条消息`,
      count: entry.count
    });
  }

  return edges;
}

function buildThreadGroupMap(plan) {
  const taskToGroup = new Map();
  const taskToGoal = new Map();
  if (!plan || !plan.threads) return { taskToGroup, taskToGoal };

  const threads = Array.isArray(plan.threads)
    ? plan.threads
    : (typeof plan.threads === 'object' ? Object.entries(plan.threads).map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : {}) })) : []);

  for (const thread of threads) {
    if (!thread || typeof thread !== 'object') continue;
    const groupTitle = String(thread.title || thread.name || thread.id || '').trim();
    const goal = String(thread.goal || '').trim();
    const taskIds = Array.isArray(thread.tasks) ? thread.tasks : [];
    for (const tid of taskIds) {
      const cleanId = String(tid || '').trim();
      if (!cleanId) continue;
      if (groupTitle) taskToGroup.set(cleanId, groupTitle);
      if (goal) taskToGoal.set(cleanId, goal);
    }
  }
  return { taskToGroup, taskToGoal };
}

function inferSwarmTaskStatus(explicitStatus, owner, id, membersByName, doneSenders) {
  if (typeof explicitStatus === 'string' && explicitStatus.trim()) {
    return explicitStatus.trim();
  }
  const ownerLower = String(owner || '').trim().toLowerCase();
  const idLower = String(id || '').trim().toLowerCase();
  const matchedMember = membersByName.get(ownerLower) || membersByName.get(idLower) || null;
  if (doneSenders.has(ownerLower) || doneSenders.has(idLower)) {
    return matchedMember?.isRunning ? 'running' : 'done';
  }
  if (!matchedMember) return 'pending';
  if (matchedMember.isRunning) return 'running';
  if (matchedMember.killed) return 'killed';
  return 'idle';
}

function buildFleetTasks(plan, members, delegations, doneSenders) {
  const tasks = [];
  const membersById = new Map(members.map((m) => [m.conversationId, m]));
  const membersByName = new Map();
  for (const m of members) {
    const k = String(m.agentName || '').trim().toLowerCase();
    if (k && !membersByName.has(k)) membersByName.set(k, m);
  }

  if (plan) {
    const { taskToGroup, taskToGoal } = buildThreadGroupMap(plan);
    const rawTasks = plan.tasks;
    const entries = [];
    if (Array.isArray(rawTasks)) {
      for (let i = 0; i < rawTasks.length; i++) {
        const item = rawTasks[i];
        if (typeof item === 'string') {
          entries.push([`task-${i + 1}`, item]);
        } else if (item && typeof item === 'object') {
          entries.push([String(item.id || `task-${i + 1}`), item]);
        }
      }
    } else if (rawTasks && typeof rawTasks === 'object') {
      for (const [key, val] of Object.entries(rawTasks)) {
        entries.push([String(key), val]);
      }
    }

    for (const [rawId, val] of entries) {
      const id = rawId.trim();
      if (!id) continue;
      if (typeof val === 'string') {
        const owner = id;
        const group = taskToGroup.get(id) || String(plan.goal?.title || 'Swarm 任务');
        const detail = taskToGoal.get(id);
        tasks.push({
          id,
          title: val.trim() || id,
          status: inferSwarmTaskStatus('', owner, id, membersByName, doneSenders),
          owner,
          group,
          dependencies: [],
          ...(detail ? { detail } : {})
        });
      } else if (val && typeof val === 'object') {
        const owner = String(val.owner || val.agent || val.assignee || id).trim();
        const title = String(val.title || val.description || val.summary || val.name || id).trim();
        const group = String(val.group || val.thread || taskToGroup.get(id) || plan.goal?.title || 'Swarm 任务').trim();
        const rawDeps = Array.isArray(val.dependencies)
          ? val.dependencies
          : (Array.isArray(val.dependsOn) ? val.dependsOn : []);
        const dependencies = rawDeps.map((d) => String(d || '').trim()).filter(Boolean);
        const detail = String(val.detail || val.goal || (val.title && val.description ? val.description : '') || taskToGoal.get(id) || '').trim();
        tasks.push({
          id,
          title,
          status: inferSwarmTaskStatus(val.status, owner, id, membersByName, doneSenders),
          owner,
          group,
          dependencies,
          ...(detail ? { detail } : {})
        });
      }
    }
  }

  // 将非 Swarm 子代理成员与工作流委派整理为统一任务项
  for (const m of members) {
    if (m.kind !== 'subagent') continue;
    const lowerName = String(m.agentName || '').trim().toLowerCase();
    const matchedDelegation = delegations.find((d) =>
      !d.used &&
      d.tool === 'invoke_subagent' &&
      (d.matchedId === m.conversationId || (lowerName && d.typeName.toLowerCase() === lowerName))
    );
    if (matchedDelegation) matchedDelegation.used = true;

    const parent = membersById.get(m.parentConversationId);
    const parentLabel = parent && !parent.isRoot ? parent.displayName : '';
    const group = parentLabel ? `${parentLabel} · 子代理` : '子代理委派';
    const title = matchedDelegation?.role || m.title || matchedDelegation?.typeName || m.displayName;
    const detail = matchedDelegation?.prompt ? truncateText(matchedDelegation.prompt, 160) : '';
    tasks.push({
      id: `subagent-${m.conversationId}`,
      title,
      status: m.killed ? 'killed' : (m.isRunning ? 'running' : 'done'),
      owner: m.displayName,
      group,
      dependencies: [],
      ...(detail ? { detail } : {})
    });
  }

  for (const d of delegations) {
    if (d.used) continue;
    const title = d.role || d.typeName || '子代理委派';
    const detail = d.prompt ? truncateText(d.prompt, 160) : '';
    tasks.push({
      id: d.id,
      title,
      status: 'done',
      owner: d.typeName || 'subagent',
      group: d.tool === 'run_workflow' ? '工作流编排' : '子代理委派',
      dependencies: [],
      ...(detail ? { detail } : {})
    });
  }

  return tasks;
}

function buildFleetSwimlanes(members, now) {
  return members.map((m) => {
    const startMs = m.startedAtMs ?? m.lastActiveMs ?? now;
    const rawEnd = m.lastActiveMs ?? (m.isRunning ? now : startMs);
    const endMs = Math.max(startMs, rawEnd);
    const status = m.killed ? 'killed' : (m.isRunning ? 'running' : 'idle');
    const label = m.modelLabel
      ? `${m.displayName} · ${m.modelLabel}`
      : `${m.displayName} (${m.stepsCount}步)`;
    return {
      conversationId: m.conversationId,
      agentName: m.displayName,
      startMs,
      endMs,
      status,
      label
    };
  });
}

function buildFleetSummary(members, memberMetaById) {
  let runningCount = 0;
  let idleCount = 0;
  let killedCount = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalProviderInput = 0;
  let totalCacheRead = 0;

  for (const m of members) {
    if (m.killed) killedCount += 1;
    else if (m.isRunning) runningCount += 1;
    else idleCount += 1;

    const meta = memberMetaById.get(m.conversationId);
    totalTokens += meta?.totalTokens || 0;
    totalCostUsd += m.estimatedCostUsd || 0;
    totalProviderInput += meta?.sumProviderInput || 0;
    totalCacheRead += meta?.sumCacheRead || 0;
  }

  const avgCacheHitRatePct = totalProviderInput > 0
    ? Number(Math.min(100, Math.max(0, (totalCacheRead / totalProviderInput) * 100)).toFixed(1))
    : null;

  return {
    totalMembers: members.length,
    runningCount,
    idleCount,
    killedCount,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    avgCacheHitRatePct
  };
}

/**
 * 读取指定会话的完整多 Agent 家族视图（支持从家族树任意节点锚定，全链路 Fail-Open）
 */
export function readSessionFleet(
  conversationId,
  { dataDir, appDataDir, forceRefresh = false, now = Date.now() } = {}
) {
  void forceRefresh;
  if (!isSafeConversationId(conversationId)) {
    const rawId = typeof conversationId === 'string' ? conversationId.trim() : '';
    return createEmptyFleetResponse(rawId, rawId);
  }
  const anchorId = conversationId;

  try {
    const summaries = readConversationFamilySummaries(anchorId, {
      appDataDir,
      maxAncestorHops: MAX_ANCESTOR_HOPS,
      maxDescendantDepth: MAX_DESCENDANT_DEPTH
    });
    const byId = new Map();
    const childrenByParent = new Map();
    for (const row of summaries) {
      if (!row?.conversationId) continue;
      byId.set(row.conversationId, row);
      if (row.parentConversationId) {
        if (!childrenByParent.has(row.parentConversationId)) {
          childrenByParent.set(row.parentConversationId, []);
        }
        childrenByParent.get(row.parentConversationId).push(row);
      }
    }

    const anchorRow = byId.get(anchorId) || null;

    // 1. 向上追溯祖先至顶层 rootConversationId（环保护上限 8 层）
    let rootId = anchorId;
    let cursorParent = anchorRow?.parentConversationId || '';
    const seenUp = new Set([anchorId]);
    let hops = 0;
    while (cursorParent && hops < MAX_ANCESTOR_HOPS && !seenUp.has(cursorParent)) {
      seenUp.add(cursorParent);
      rootId = cursorParent;
      const pRow = byId.get(cursorParent);
      cursorParent = pRow?.parentConversationId || '';
      hops += 1;
    }

    // 若摘要库无记录，探测单会话本地 DB 或 brain 目录是否真实存在
    const rootDir = getAntigravityRoot(appDataDir);
    const hasLocalAnchorArtifacts =
      existsSync(join(rootDir, 'conversations', `${anchorId}.db`)) ||
      existsSync(join(rootDir, 'brain', anchorId));
    const hasTreeEvidence =
      Boolean(anchorRow) ||
      byId.has(rootId) ||
      childrenByParent.has(rootId) ||
      childrenByParent.has(anchorId) ||
      hasLocalAnchorArtifacts;

    if (!hasTreeEvidence) {
      return createEmptyFleetResponse(anchorId, anchorId);
    }

    // 2. 从 rootId 向下广度遍历收集全部后代（环保护上限 6 层）
    const treeEntries = [];
    const visitedDown = new Set([rootId]);
    const rootRow = byId.get(rootId) || {
      conversationId: rootId,
      title: '',
      stepCount: 0,
      lastModifiedMs: 0,
      status: '',
      agentName: '',
      parentConversationId: '',
      killed: false,
      isRunning: false
    };
    treeEntries.push({ row: rootRow, depth: 0 });

    let frontier = [rootId];
    for (let depth = 1; depth <= MAX_DESCENDANT_DEPTH && frontier.length > 0; depth++) {
      const nextFrontier = [];
      for (const pid of frontier) {
        const children = childrenByParent.get(pid) || [];
        for (const child of children) {
          const cid = child.conversationId;
          if (!cid || visitedDown.has(cid)) continue;
          visitedDown.add(cid);
          nextFrontier.push(cid);
          treeEntries.push({ row: child, depth });
        }
      }
      frontier = nextFrontier;
    }

    // 若向上回溯超过 6 层导致 anchorId 未被 BFS 触及，保底纳入家族列表
    if (anchorRow && !visitedDown.has(anchorId)) {
      visitedDown.add(anchorId);
      treeEntries.push({ row: anchorRow, depth: hops });
    }

    // 3. 选取最多 40 个成员读取 DB 与 transcript（优先 root、anchor 与运行中成员）
    const prioritizedForIo = [...treeEntries].sort((a, b) => {
      const aPri = (a.row.conversationId === rootId ? 4 : 0) +
        (a.row.conversationId === anchorId ? 3 : 0) +
        (a.row.isRunning ? 2 : 0);
      const bPri = (b.row.conversationId === rootId ? 4 : 0) +
        (b.row.conversationId === anchorId ? 3 : 0) +
        (b.row.isRunning ? 2 : 0);
      if (aPri !== bPri) return bPri - aPri;
      if (a.depth !== b.depth) return a.depth - b.depth;
      return (b.row.lastModifiedMs || 0) - (a.row.lastModifiedMs || 0);
    });
    const allowedIoIds = new Set(
      prioritizedForIo.slice(0, MAX_MEMBER_DB_READS).map((item) => item.row.conversationId)
    );

    const allTreeIds = treeEntries.map((item) => item.row.conversationId);
    const customSubagentNames = loadStateCustomSubagentNames(allTreeIds, { dataDir, now });
    const memberMetaById = new Map();

    for (const { row } of treeEntries) {
      const cid = row.conversationId;
      const allowIo = allowedIoIds.has(cid);
      const transcriptEntries = allowIo ? readBoundedTranscriptEntries(cid, appDataDir) : [];

      for (const entry of transcriptEntries) {
        const calls = Array.isArray(entry.tool_calls)
          ? entry.tool_calls
          : (Array.isArray(entry.toolCalls) ? entry.toolCalls : []);
        for (const call of calls) {
          if (String(call?.name || '').trim().toLowerCase() !== 'invoke_subagent') continue;
          const args = unwrapArgsObject(call.args ?? call.arguments ?? call.input);
          const typeName = String(args.TypeName ?? args.typeName ?? '').trim().toLowerCase();
          if (typeName && !BUILTIN_SUBAGENT_NAMES.has(typeName)) {
            customSubagentNames.add(typeName);
          }
        }
      }

      const metrics = computeMemberDbMetrics(row, {
        appDataDir,
        transcriptEntries,
        readDb: allowIo
      });
      memberMetaById.set(cid, {
        ...metrics,
        transcriptEntries
      });
    }

    // 4. 组装标准化 FleetMemberNode 列表
    const effectiveCustomSet = customSubagentNames.size > 0 ? customSubagentNames : null;
    const members = treeEntries.map(({ row, depth }) => {
      const cid = row.conversationId;
      const meta = memberMetaById.get(cid);
      const isRoot = cid === rootId;
      const isSelf = cid === anchorId;
      const agentName = String(row.agentName || '').trim();
      const title = String(row.title || '').trim();
      const kind = classifyMemberKind(row, rootId, effectiveCustomSet);
      const displayName = agentName || (isRoot ? (title || '主会话') : cid.slice(0, 8));

      return {
        conversationId: cid,
        parentConversationId: String(row.parentConversationId || '').trim(),
        agentName,
        displayName,
        title,
        kind,
        depth,
        isSelf,
        isRoot,
        status: String(row.status || ''),
        isRunning: Boolean(row.isRunning),
        killed: Boolean(row.killed),
        model: meta.model,
        modelLabel: meta.modelLabel,
        stepsCount: meta.stepsCount,
        turnsCount: meta.turnsCount,
        ctxTokens: meta.ctxTokens,
        contextMaxTokens: meta.contextMaxTokens,
        contextFillPct: meta.contextFillPct,
        cacheHitRatePct: meta.cacheHitRatePct,
        estimatedCostUsd: meta.estimatedCostUsd,
        unexpectedDrops: meta.unexpectedDrops,
        startedAtMs: meta.startedAtMs,
        lastActiveMs: meta.lastActiveMs,
        activeDurationMs: meta.activeDurationMs
      };
    });

    members.sort((a, b) => {
      if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1;
      if (a.depth !== b.depth) return a.depth - b.depth;
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      const ta = a.startedAtMs ?? a.lastActiveMs ?? 0;
      const tb = b.startedAtMs ?? b.lastActiveMs ?? 0;
      if (ta !== tb) return ta - tb;
      return a.conversationId.localeCompare(b.conversationId);
    });

    // 5. 提取跨 Agent 消息、边、任务板与泳道
    const { hasSwarmPlan, swarmPlanPath, plan } = readSwarmPlan(rootId, appDataDir);
    const { messages, delegations, doneSenders } = extractCollaborationFromTranscripts(
      members,
      memberMetaById,
      rootId,
      now
    );
    const edges = buildFleetEdges(members, messages);
    const tasks = buildFleetTasks(plan, members, delegations, doneSenders);
    const swimlanes = buildFleetSwimlanes(members, now);
    const summary = buildFleetSummary(members, memberMetaById);

    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      found: true,
      anchorConversationId: anchorId,
      rootConversationId: rootId,
      hasSwarmPlan,
      swarmPlanPath,
      summary,
      members,
      edges,
      tasks,
      swimlanes,
      messages
    };
  } catch {
    return createEmptyFleetResponse(anchorId, anchorId);
  }
}
