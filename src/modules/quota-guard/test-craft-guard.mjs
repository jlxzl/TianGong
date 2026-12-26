/**
 * 天工（TianGong）跨项目测试分层引导、回执惰性封存与防重跑护栏（Quota Guard 子模块）
 * - PreInvocation：向单会话轻量注入当前项目 docs/test-tiers.json 分层入口与最新全量回执状态（零 Prompt Cache 影响）
 * - PreToolUse：
 *   1) 在写文件/运行命令前惰性封存已完成的在途测试回执（确保封存早于下一次改码，Fail-Closed）
 *   2) 四态回执复用护栏（状态 A 零改动 / 状态 B 纯发版元数据 / 状态 C 少量非核心增量 首次温和拦停，重发或 #force-test 放行）
 *   3) 日常开发误跑全量/T2 温和引导至 T0/T1（仅项目有契约且非发布/全量意图时触发，重发或 #full-test 放行）
 *   4) 对获准放行的可复用测试命令登记 pendingRun（含开始时快照）
 * - Stop：在正常/早退前 Fail-Open 封存本轮已通过测试回执（兼容前台命令、fast_run_checks 与后台 TASK_COMPLETION）
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAutomationHookPayload, isSwarmSystemRoleName } from '../../core/antigravity-db.mjs';
import { captureWorkspaceSnapshot } from '../../core/workspace-snapshot.mjs';
import { appendEvent } from '../../core/events.mjs';
import { requirePlainPath } from '../../core/plain-path.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import {
  classifyTestCommand,
  DEFAULT_MAX_LOCAL_DELTA_FILES,
  DEFAULT_RECEIPT_TTL_MS,
  detectRedToGreenEvidence,
  dropPendingTestRuns,
  findBestReceiptVerdict,
  hasPendingTestRunsFast,
  inspectLatestFullReceipt,
  isPureDocPath,
  peekLatestFullReceiptMeta,
  readWorkspaceTestLedger,
  recordPendingTestRun,
  recordTestFailureObservation,
  sealTestReceipt
} from '../../core/test-receipts.mjs';
import { MAX_TEST_REPORT_BYTES, parseTestReport } from '../../core/test-results.mjs';
import { loadTestTiers, matchTestTiersForPaths } from '../../core/test-tiers.mjs';
import {
  classifyToolResult,
  commandExitCode,
  commandSkipped,
  extractBackgroundTaskId,
  parseBatchCheckReceipts,
  pendingToolBatch,
  rawResultBody,
  resultHeader,
  toolCallKey
} from '../../core/tool-result.mjs';
import { hostTaskResult } from '../../core/verification-tasks.mjs';
import { hasEscapeHatch, isSilentActive, resolvePolicyWorkspaceRoot } from './helpers.mjs';
import {
  hydrateTruncatedTurnEntries,
  parseToolArgsObject,
  readTranscriptTailEntries,
  resolveTranscriptPath,
  unwrapArray,
  unwrapString
} from './live-verification-guard.mjs';
import { countTranscriptCompactions } from '../../core/compaction-tracker.mjs';

const RETRY_WINDOW_MS = 10 * 60 * 1000;
const HOST_TRUNCATED_FILE_RE = /^The tool's output was truncated due to being too long\. You can find the full output in a file at (file:\/\/\/[^\s\r\n]+?)\.?(?:\s|$)/;
const RELEASE_OR_FULL_INTENT_RE = /(?:全量测试|全量回归|完整测试|完整回归|全部测试|跑全量|重跑全量|正式发版|发版|发布|打标|打\s*tag|release|full\s*(?:test|suite|regression)|run\s+all\s+tests|npm\s+test\b|dotnet\s+test\b|test:t2)/i;
const GLOBAL_DAILY_PATH_RE = /(?:^|\/)(?:package(?:-lock)?\.json|(?:pnpm-lock|pnpm-workspace)\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|poetry\.lock|global\.json|nuget\.config|directory\.[^/]+\.(?:props|targets)|[^/]+\.(?:slnx?|csproj|props|targets|runsettings)|(?:tsconfig|jsconfig|appsettings)(?:\.[^/]*)?\.json|[^/]+\.config\.[^/]+|scripts\/(?:test[^/]*|build[^/]*)\.[^/]+|test\/helpers\/isolate-tiangong-home\.mjs)$/i;

const BATCH_CHECKS_TOOL_NAMES = new Set([
  'mcp_agy-fast_fast_run_checks',
  'fast_run_checks',
  'mcp__agy-fast__fast_run_checks'
]);

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch',
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

function shortHash(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function getTestCraftConfig(ctx) {
  const raw = ctx?.settings?.modules?.quotaGuard?.testCraft;
  return {
    enabled: raw?.enabled !== false,
    injectGuidance: raw?.injectGuidance !== false,
    receiptReuseEnabled: raw?.receiptReuseEnabled !== false,
    receiptTtlMs: Number.isFinite(raw?.receiptTtlHours) && raw.receiptTtlHours > 0
      ? raw.receiptTtlHours * 60 * 60 * 1000
      : DEFAULT_RECEIPT_TTL_MS,
    maxLocalDeltaFiles: Number.isSafeInteger(raw?.maxLocalDeltaFiles) && raw.maxLocalDeltaFiles >= 0
      ? raw.maxLocalDeltaFiles
      : DEFAULT_MAX_LOCAL_DELTA_FILES,
    dailyFullGuardEnabled: raw?.dailyFullGuardEnabled !== false
  };
}

function resolveWorkspaceRoot(payload, ctx) {
  const root = ctx?.workspaceRoot ||
    resolvePolicyWorkspaceRoot(payload) ||
    (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '') ||
    payload?.workspaceRoot ||
    payload?.cwd ||
    '';
  const clean = String(root || '').trim();
  return clean && isAbsolute(clean) && existsSync(clean) ? resolve(clean) : '';
}

// 严格全量读取已核验的宿主日志文件（超过 MAX_TEST_REPORT_BYTES 则 Fail-Closed 返回空，绝不用半截尾段冒充全量通过）。
function readCompleteVerifiedLog(filePath) {
  try {
    const st = requirePlainPath(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TEST_REPORT_BYTES) return '';
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

// 仅从宿主截断前缀头提取同步骤 output.txt 路径，拒绝扫描命令 stdout 中可能伪造的 URL。
function readVerifiedStepOutputComplete(rawContent, memberDir, expectedStep) {
  if (!memberDir || !Number.isFinite(expectedStep)) return '';
  const body = rawResultBody(rawContent).trimStart();
  const m = HOST_TRUNCATED_FILE_RE.exec(body);
  if (!m) return '';
  const url = m[1];
  if (/[?#]/.test(url)) return '';
  try {
    const abs = resolve(fileURLToPath(url));
    const expected = resolve(join(memberDir, 'steps', String(expectedStep), 'output.txt'));
    if (relative(expected, abs) !== '') return '';
    return readCompleteVerifiedLog(abs);
  } catch {
    return '';
  }
}

function extractCheckCommandsFromToolCall(toolName, rawArgs) {
  const lower = String(toolName || '').trim().toLowerCase();
  let effectiveName = lower;
  let args = parseToolArgsObject(rawArgs);

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName ?? args.tool_name).trim().toLowerCase();
    if (innerTool === 'run_checks' || innerTool === 'fast_run_checks') {
      effectiveName = 'fast_run_checks';
      args = parseToolArgsObject(args.Arguments ?? args.arguments);
    }
  }

  if (effectiveName === 'run_command') {
    const cmd = unwrapString(args.CommandLine ?? args.commandLine ?? args.command ?? args.Command ?? args.cmd).trim();
    const cwd = unwrapString(args.Cwd ?? args.cwd ?? args.WorkingDirectory ?? args.workingDirectory).trim();
    return cmd ? { toolKind: 'run_command', batchArgs: null, items: [{ name: '', command: cmd, cwd }] } : null;
  }

  if (BATCH_CHECKS_TOOL_NAMES.has(effectiveName)) {
    const list = unwrapArray(args.commands ?? args.Commands);
    const baseCwd = unwrapString(args.cwd ?? args.Cwd).trim();
    const items = [];
    for (const item of list) {
      const obj = parseToolArgsObject(item);
      const cmd = unwrapString(obj.command ?? obj.Command ?? obj.cmd).trim();
      if (!cmd) continue;
      items.push({
        name: unwrapString(obj.name ?? obj.Name).trim(),
        command: cmd,
        cwd: unwrapString(obj.cwd ?? obj.Cwd).trim() || baseCwd
      });
    }
    return items.length ? { toolKind: 'batch_checks', batchArgs: args, items } : null;
  }

  return null;
}

function normalizeCmdKey(cmd) {
  return String(cmd || '').trim().replace(/\s+/g, ' ');
}

/**
 * 从 fast_run_checks 输出中提取逐项状态与子块正文，用于在整批出现失败项（parseBatchCheckReceipts Fail-Closed 短路）时
 * 仍能精准识别究竟哪一条子命令失败，并提取其真实 exitCode 与 parseTestReport 失败统计。
 */
function extractBatchCheckOutcomesByCommand(body, entry, items = []) {
  const byCmd = new Map();
  const text = String(body || '');
  const structured = (entry?.structuredContent ?? entry?.structured_content)?.results;
  if (Array.isArray(structured)) {
    for (const row of structured) {
      if (!row || typeof row !== 'object') continue;
      const cmd = String(row.command || '').trim();
      if (!cmd) continue;
      const out = typeof row.output === 'string' ? row.output : (typeof row.stdout === 'string' ? row.stdout : '');
      const rowStatus = String(row.status || '').trim().toUpperCase();
      if (row.skipped === true || rowStatus === 'SKIP' || rowStatus === 'SKIPPED') {
        byCmd.set(normalizeCmdKey(cmd), {
          status: 'SKIP',
          exitCode: null,
          output: out
        });
        continue;
      }
      const exitRaw = row.exitCode ?? row.exit_code;
      const exitCode = exitRaw !== null && exitRaw !== undefined && Number.isFinite(Number(exitRaw))
        ? Number(exitRaw)
        : (row.ok === true ? 0 : 1);
      byCmd.set(normalizeCmdKey(cmd), {
        status: row.ok === true && exitCode === 0 && !row.timedOut ? 'PASS' : (row.timedOut ? 'TIMEOUT' : 'FAIL'),
        exitCode,
        output: out
      });
    }
  }
  const sections = [...text.matchAll(/^(?:##\s*)?\[(PASS|FAIL|SKIP|TIMEOUT)\][ \t]+([^\r\n]+)(?:\r?\n\$ ([^\r\n]+))?/gm)];
  for (let i = 0; i < sections.length; i += 1) {
    const match = sections[i];
    const status = match[1].toUpperCase();
    const rawTitle = String(match[2] || '').trim();
    const cmdLine = String(match[3] || '').trim();
    const sectionOutput = text.slice(match.index + match[0].length, sections[i + 1]?.index ?? text.length);
    const titleName = rawTitle.replace(/\s+\([^)]*\)\s*$/, '').trim();
    let matchedCmd = cmdLine;
    if (!matchedCmd && Array.isArray(items)) {
      const hitItem = items.find((it) => (it.name && it.name === titleName) || normalizeCmdKey(it.command) === normalizeCmdKey(titleName));
      if (hitItem) matchedCmd = hitItem.command;
    }
    if (!matchedCmd) continue;
    const key = normalizeCmdKey(matchedCmd);
    if (byCmd.has(key)) continue;
    const exitM = /\bexit(?: code)?\s*[:= ]+\s*(-?\d+)/i.exec(rawTitle);
    const exitCode = exitM
      ? Number(exitM[1])
      : (status === 'SKIP' ? null : (commandExitCode(sectionOutput) ?? (status === 'PASS' ? 0 : 1)));
    byCmd.set(key, {
      status,
      exitCode,
      output: sectionOutput
    });
  }
  return byCmd;
}

function entryTimestampMs(entry, fallback) {
  const parsed = Date.parse(entry?.created_at || entry?.timestamp || '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * 惰性扫描 transcript.jsonl，封存本工作区在途已通过的测试回执并清理已失败/中止项。
 * - 无在途测试时 <1ms 返回，零 Git 与磁盘扫描开销
 * - 严格 Fail-Closed：仅在 exitCode=0、parseTestReport 零失败零跳过且工作树快照未变动时封存
 */
export function sealWorkspaceTestReceipts(payload, ctx) {
  try {
    const tcCfg = getTestCraftConfig(ctx);
    if (!tcCfg.enabled || !tcCfg.receiptReuseEnabled) return { sealedCount: 0, droppedCount: 0 };
    const wsRoot = resolveWorkspaceRoot(payload, ctx);
    const dataDir = ctx?.dataDir;
    const conversationId = String(payload?.conversationId || '').trim();
    if (!wsRoot || !dataDir || !conversationId) return { sealedCount: 0, droppedCount: 0 };

    if (!hasPendingTestRunsFast(wsRoot, dataDir, conversationId)) {
      return { sealedCount: 0, droppedCount: 0 };
    }

    const ledger = readWorkspaceTestLedger(wsRoot, dataDir);
    const pendingList = ledger.pendingRuns.filter((p) => p?.conversationId === conversationId);
    if (!pendingList.length) return { sealedCount: 0, droppedCount: 0 };

    const transcriptPath = resolveTranscriptPath(payload, { appDataDir: ctx.appDataDir });
    if (!transcriptPath) return { sealedCount: 0, droppedCount: 0 };
    const memberDir = dirname(dirname(transcriptPath));

    let entries = readTranscriptTailEntries(transcriptPath);
    if (!entries.length) return { sealedCount: 0, droppedCount: 0 };
    entries = hydrateTruncatedTurnEntries(entries, transcriptPath);

    const now = ctx.now ?? Date.now();
    const pendingById = new Map(pendingList.map((p) => [p.id, p]));
    const byCallId = new Map();
    const byCommand = new Map();
    for (const p of pendingList) {
      if (p.callId) byCallId.set(p.callId, p);
      const k = normalizeCmdKey(p.command);
      if (!byCommand.has(k)) byCommand.set(k, []);
      byCommand.get(k).push(p);
    }

    const consumedPendingIds = new Set();
    const matchPending = (callId, command, callAtMs, resultAtMs, { consume = true } = {}) => {
      if (callId && byCallId.has(callId)) {
        const direct = byCallId.get(callId);
        if (!consumedPendingIds.has(direct.id)) {
          if (consume) consumedPendingIds.add(direct.id);
          return direct;
        }
        return null;
      }
      const arr = byCommand.get(normalizeCmdKey(command)) || [];
      // 无 callId 回退匹配：严格要求完成时间 >= startedAt - 5000 且调用时间距 startedAt 最近，避免旧结果串封给新命令
      let best = null;
      let bestDelta = Infinity;
      for (const cand of arr) {
        if (consumedPendingIds.has(cand.id)) continue;
        if (resultAtMs < cand.startedAt - 5000) continue;
        if (callAtMs > 0 && callAtMs < cand.startedAt - 5000) continue;
        const delta = Math.abs((callAtMs || resultAtMs) - cand.startedAt);
        if (delta < bestDelta) {
          best = cand;
          bestDelta = delta;
        }
      }
      if (best && consume) consumedPendingIds.add(best.id);
      return best;
    };

    const completedOutcomes = new Map(); // pending.id -> { exitCode, skipped, report, completedAt }
    const bgTasks = new Map(); // taskId -> { step, at, pending }
    let batch = null;

    for (const entry of entries) {
      const type = String(entry?.type || '').toUpperCase();
      const atMs = entryTimestampMs(entry, now);

      if (entry?.source === 'SYSTEM' && bgTasks.size > 0) {
        const doneTask = hostTaskResult(entry, memberDir, bgTasks);
        if (doneTask) {
          const info = bgTasks.get(doneTask.task_id);
          if (info?.pending) {
            let outputText = String(doneTask.content || '');
            const isTruncated = outputText.startsWith("The tool's output was truncated") || /<truncated\b/i.test(outputText);
            if (doneTask.exit_code === 0 && isTruncated) {
              // 后台任务输出被截断时，绝不信任预览尾段，必须完整读回已核验的宿主 tasks/task-<step>.log
              const logPath = join(memberDir, 'tasks', `task-${doneTask.step_index}.log`);
              outputText = readCompleteVerifiedLog(logPath);
            }
            const report = outputText ? parseTestReport(outputText) : null;
            completedOutcomes.set(info.pending.id, {
              exitCode: doneTask.exit_code,
              skipped: !report || commandSkipped(outputText, report),
              report,
              outputText: String(outputText || '').slice(0, 8000),
              completedAt: atMs
            });
          }
          continue;
        }
      }

      if (type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        batch = pendingToolBatch(entry.tool_calls.map((tc) => {
          const key = toolCallKey(tc?.id ?? tc?.tool_call_id ?? tc?.toolCallId);
          return {
            callKey: key,
            id: key,
            name: tc?.name || '',
            args: tc?.args,
            step: entry.step_index,
            at: atMs
          };
        }));
        continue;
      }

      if (type === 'TOOL_RESULT' && batch) {
        const key = toolCallKey(entry.tool_call_id ?? entry.toolCallId ?? entry.id);
        const call = batch.take(entry, key);
        if (!call) continue;
        const extracted = extractCheckCommandsFromToolCall(call.name, call.args);
        if (!extracted) continue;

        if (extracted.toolKind === 'run_command') {
          const cmd = extracted.items[0].command;
          const cls = classifyToolResult(entry, { command: cmd });
          const header = resultHeader(entry.content);

          if (cls === 'started') {
            const taskId = entry.task_id ?? entry.taskId ?? extractBackgroundTaskId(header.body);
            if (taskId) {
              const stepM = /\/task-(\d+)$/.exec(taskId);
              const step = stepM ? Number(stepM[1]) : Number(call.step);
              if (Number.isFinite(step)) {
                const pending = matchPending(call.id, cmd, call.at, atMs, { consume: false });
                if (pending) {
                  bgTasks.set(taskId, { step, at: call.at || atMs, pending });
                  consumedPendingIds.add(pending.id);
                }
              }
            }
            continue;
          }

          const pending = matchPending(call.id, cmd, call.at, atMs);
          if (!pending) continue;

          if (cls === 'failed' || cls === 'cancelled') {
            const failReport = header.body ? parseTestReport(header.body) : null;
            completedOutcomes.set(pending.id, {
              exitCode: commandExitCode(header.body) ?? 1,
              skipped: false,
              report: failReport?.recognized ? failReport : null,
              outputText: String(header.body || '').slice(0, 8000),
              completedAt: atMs
            });
            continue;
          }

          if (cls === 'completed') {
            const code = commandExitCode(header.body) ?? (entry.exit_code ?? entry.exitCode ?? 0);
            let body = header.body;
            if (code === 0 && (header.truncated || entry.truncated_fields?.includes?.('content'))) {
              // 前台输出被截断时，只认宿主前缀指向同步骤 output.txt 的完整文件；读不到或超限即 Fail-Closed 放弃封存
              const expectedStep = Number(entry.step_index ?? call.step);
              body = readVerifiedStepOutputComplete(entry.content, memberDir, expectedStep);
            }
            const report = body ? parseTestReport(body) : null;
            completedOutcomes.set(pending.id, {
              exitCode: code,
              skipped: !report || commandSkipped(body, report),
              report,
              outputText: String(body || header.body || '').slice(0, 8000),
              completedAt: atMs
            });
          }
          continue;
        }

        if (extracted.toolKind === 'batch_checks') {
          const header = resultHeader(entry.content);
          const batchDetailsByCmd = extractBatchCheckOutcomesByCommand(header.body, entry, extracted.items);
          const receipts = parseBatchCheckReceipts({
            args: extracted.batchArgs,
            header,
            entry,
            at: call.at || atMs,
            completedAt: atMs,
            readFields: (text) => {
              const parsed = parseTestReport(text);
              return {
                skipped: commandSkipped(text, parsed),
                tests: parsed.recognized ? parsed : undefined,
                snippet: String(text || '').slice(0, 2000)
              };
            }
          });
          for (const rcpt of receipts) {
            const pending = matchPending(call.id ? `${call.id}:${normalizeCmdKey(rcpt.command)}` : '', rcpt.command, call.at, atMs);
            if (!pending) continue;
            const detail = batchDetailsByCmd.get(normalizeCmdKey(rcpt.command));
            const sectionOutput = detail?.output || rcpt.snippet || '';
            const detailReport = !rcpt.tests && sectionOutput ? parseTestReport(sectionOutput) : null;
            const effectiveReport = rcpt.tests || (detailReport?.recognized ? detailReport : null);
            const itemActuallyFailed = !rcpt.passed && (!detail || (detail.status !== 'PASS' && detail.status !== 'SKIP'));
            completedOutcomes.set(pending.id, {
              exitCode: rcpt.passed ? 0 : (detail ? detail.exitCode : 1),
              skipped: Boolean(rcpt.skipped),
              report: effectiveReport,
              outputText: String(sectionOutput).slice(0, 8000),
              suppressFailureObs: !itemActuallyFailed,
              completedAt: atMs
            });
          }
        }
      }
    }

    if (completedOutcomes.size === 0) return { sealedCount: 0, droppedCount: 0, failedObservedCount: 0, redToGreen: null };

    const loadedTiers = loadTestTiers(wsRoot);
    const contract = loadedTiers.valid ? loadedTiers.config : null;
    const currentSnapshot = captureWorkspaceSnapshot(wsRoot);
    let sealedCount = 0;
    let failedObservedCount = 0;
    const toDrop = [];

    for (const [pendingId, outcome] of completedOutcomes.entries()) {
      const okCandidate = Boolean(
        outcome.exitCode === 0 &&
        !outcome.skipped &&
        outcome.report?.recognized &&
        outcome.report?.ok &&
        outcome.report.total > 0 &&
        outcome.report.failed === 0 &&
        outcome.report.skipped === 0 &&
        outcome.report.cancelled === 0 &&
        outcome.report.pending === 0
      );
      if (!okCandidate) {
        const pendingInfo = pendingById.get(pendingId);
        const isRealFailure = Boolean(
          !outcome.suppressFailureObs && (
            (Number.isFinite(outcome.exitCode) && outcome.exitCode !== 0) ||
            (outcome.report?.recognized && (outcome.report.failed > 0 || !outcome.report.ok))
          )
        );
        if (pendingInfo && isRealFailure) {
          const obs = recordTestFailureObservation(wsRoot, dataDir, {
            at: outcome.completedAt || now,
            conversationId: pendingInfo.conversationId || conversationId,
            callId: pendingInfo.callId || pendingInfo.id,
            command: pendingInfo.command,
            normalizedCommand: pendingInfo.normalizedCommand,
            tier: pendingInfo.tier,
            scope: pendingInfo.scope,
            exitCode: outcome.exitCode,
            report: outcome.report,
            outputText: outcome.outputText || '',
            workspaceStamp: currentSnapshot?.ok ? (currentSnapshot.digest || currentSnapshot.head || '') : (pendingInfo.snapshot?.digest || '')
          }, { now, testTiersConfig: contract });
          if (obs) failedObservedCount += 1;
        }
        toDrop.push(pendingId);
        continue;
      }
      if (!currentSnapshot?.ok) continue;
      const res = sealTestReceipt(wsRoot, dataDir, pendingId, outcome, { now, currentSnapshot });
      if (res.sealed) {
        sealedCount += 1;
        appendEvent({
          ts: now,
          event: 'TestCraft',
          rule: 'test_receipt_sealed',
          action: 'record',
          conversationId,
          target: res.receipt.command.slice(0, 120),
          reason: `已封存工作区测试回执（${res.receipt.tier}，${res.receipt.tests.passed}/${res.receipt.tests.total} 通过，0 跳过）`
        }, { dataDir });
      }
    }

    if (toDrop.length > 0) {
      dropPendingTestRuns(wsRoot, dataDir, toDrop, { now });
    }
    const redToGreen = sealedCount > 0
      ? detectRedToGreenEvidence(wsRoot, dataDir, { now, conversationId })
      : null;
    return { sealedCount, droppedCount: toDrop.length, failedObservedCount, redToGreen };
  } catch {
    return { sealedCount: 0, droppedCount: 0, failedObservedCount: 0, redToGreen: null };
  }
}

function formatAgeMinutes(ageMs) {
  const mins = Math.max(0, Math.round(Number(ageMs || 0) / 60000));
  return mins <= 1 ? '刚通过（<1 分钟前）' : `${mins} 分钟前`;
}

function resolveSuggestedAlternative(contract, changedPaths, fallbackTier = 't0') {
  if (!contract) return '';
  const matched = matchTestTiersForPaths(contract, changedPaths || []);
  if (fallbackTier === 't1') {
    if (matched.t1Domains.length > 0) {
      return matched.t1Domains.map((d) => d.command).join(' && ');
    }
    if (contract.tiers?.t1?.command) return contract.tiers.t1.command;
  }
  if (matched.t0Domains.length > 0) {
    return matched.t0Domains.map((d) => d.command).join(' && ');
  }
  return contract.tiers?.t0?.command || contract.tiers?.t1?.command || contract.tiers?.t0?.filterTemplate || '';
}

/**
 * PreInvocation 轻量注入：向单会话展示当前项目 docs/test-tiers.json 分层入口与最新全量回执状态。
 * - 每会话最多注 1 次（压缩后重注；或新轮次出现更新的全量通过回执时更新一次）
 * - 工作区既无测试契约又无通过回执时不注入，零噪声
 */
export function evaluateTestCraftPreInvocation(payload, ctx, { getHierarchy } = {}) {
  try {
    const tcCfg = getTestCraftConfig(ctx);
    if (!tcCfg.enabled || !tcCfg.injectGuidance) return null;

    const conversationId = String(payload?.conversationId || '').trim();
    const lastUserInput = String(payload?.lastUserInput || '');
    if (!conversationId || hasEscapeHatch(lastUserInput, '#skip-test-craft')) return null;
    if (isAutomationHookPayload(payload)) return null;

    const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
    if (hierarchy?.self?.isChild) return null;
    if (isSwarmSystemRoleName(String(hierarchy?.self?.agentName || ''))) return null;

    const wsRoot = resolveWorkspaceRoot(payload, ctx);
    if (!wsRoot) return null;

    const loaded = loadTestTiers(wsRoot);
    const contract = loaded.valid ? loaded.config : null;
    const now = ctx.now ?? Date.now();
    const dataDir = ctx.dataDir;

    // 性能快路径：先以零 Git 开销检查会话去重态、压缩次数与最新全量回执时间戳，真正需要注入时才跑快照 diff
    const latestMeta = tcCfg.receiptReuseEnabled && dataDir
      ? peekLatestFullReceiptMeta(wsRoot, dataDir)
      : null;
    if (!contract && !latestMeta) return null;

    const stateKey = `${conversationId}::onDemandTestCraft`;
    const prev = getStateKey(stateKey, { dataDir, now });
    const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
    const latestMetaSealedAt = Number(latestMeta?.sealedAt || 0);
    const invNum = Number(payload?.invocationNum ?? 0);

    const isFirstInject = !prev;
    const isCompacted = Boolean(prev && compactionCount > Number(prev.compactionCount || 0));
    const isNewReceiptOnNewTurn = Boolean(
      prev &&
      invNum === 0 &&
      latestMetaSealedAt > 0 &&
      latestMetaSealedAt > Number(prev.lastReceiptSealedAt || 0)
    );

    if (!isFirstInject && !isCompacted && !isNewReceiptOnNewTurn) return null;

    const fullVerdict = latestMeta && tcCfg.receiptReuseEnabled && dataDir
      ? inspectLatestFullReceipt(wsRoot, {
          dataDir,
          now,
          ttlMs: tcCfg.receiptTtlMs,
          maxLocalDeltaFiles: contract?.release?.maxLocalDeltaFiles ?? tcCfg.maxLocalDeltaFiles,
          testTiersConfig: contract
        })
      : null;

    const activeReceiptVerdict = fullVerdict && ['A', 'B', 'C'].includes(fullVerdict.state) ? fullVerdict : null;
    if (!contract && !activeReceiptVerdict) return null;
    const latestSealedAt = Number(activeReceiptVerdict?.receipt?.sealedAt || latestMetaSealedAt || 0);

    const lines = [];
    if (contract) {
      const t0 = contract.tiers?.t0?.command || contract.tiers?.t0?.filterTemplate || '-';
      const t1 = contract.tiers?.t1?.command || '-';
      const t2Keys = Object.keys(contract.tiers?.t2 || {});
      lines.push(`【天工分层测试速查】（${loaded.rel}）日常改码优先用子测试，避免机械重跑全量：`);
      lines.push(`- T0 极速：\`${t0}\` | T1 常规：\`${t1}\`${t2Keys.length ? ` | T2 专项：${t2Keys.join('/')}` : ''}`);
      if (contract.harness?.sharedPool) {
        lines.push(`- 共享隔离底座：\`${contract.harness.sharedPool}\`（新增测试默认复用）`);
      }
    } else {
      lines.push('【天工测试回执状态】检测到当前工作区已有近期通过的全量测试回执：');
    }

    if (activeReceiptVerdict) {
      const r = activeReceiptVerdict.receipt;
      const ageLabel = formatAgeMinutes(activeReceiptVerdict.ageMs);
      if (activeReceiptVerdict.state === 'A') {
        lines.push(`- 最新全量回执：${ageLabel}已通过 \`${r.command}\`（${r.tests.passed}/${r.tests.total} 通过，0 跳过），当前工作树零代码改动，可直接复用无需重跑（强跑附 #force-test）。`);
      } else if (activeReceiptVerdict.state === 'B') {
        const smoke = contract?.release?.verifyCommand || resolveSuggestedAlternative(contract, activeReceiptVerdict.changedPaths, 't0') || '构建 + 快速冒烟';
        lines.push(`- 最新全量回执：${ageLabel}已通过 \`${r.command}\`（${r.tests.passed}/${r.tests.total}），之后仅改文档/版本号元数据（${activeReceiptVerdict.changedPaths.slice(0, 4).join('、')}），发版免重跑全量，跑 \`${smoke}\` 即可。`);
      } else if (activeReceiptVerdict.state === 'C') {
        const inc = resolveSuggestedAlternative(contract, activeReceiptVerdict.localCode, 't1') || '受影响增量测试';
        lines.push(`- 最新全量回执：${ageLabel}已通过 \`${r.command}\`（${r.tests.passed}/${r.tests.total}），之后仅改 ${activeReceiptVerdict.localCode.length} 个非核心文件（${activeReceiptVerdict.localCode.join('、')}），建议改跑 \`${inc}\` 替代全量。`);
      }
    }

    if (!ctx.dryRun) {
      markStateKey(stateKey, {
        compactionCount,
        lastReceiptSealedAt: latestSealedAt,
        injectedAt: now
      }, { dataDir, now });
      appendEvent({
        ts: now,
        event: 'PreInvocation',
        rule: 'test_craft_guidance_inject',
        action: 'inject',
        conversationId,
        target: loaded.rel || 'workspace-test-receipt',
        reason: isNewReceiptOnNewTurn
          ? '新轮次检测到近期全量通过回执，已注入回执复用状态'
          : (isCompacted ? '压缩后已重注项目分层测试入口' : '首轮已注入项目分层测试入口与回执状态')
      }, { dataDir });
    }

    return {
      injectSteps: [
        ctx.prepareSystemMessage ? ctx.prepareSystemMessage(lines.join('\n')) : { systemMessage: { systemMessage: lines.join('\n') } }
      ]
    };
  } catch {
    return null;
  }
}

function isWriteTool(toolName, args) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (WRITE_TOOL_NAMES.has(lower)) return true;
  if (lower === 'call_mcp_tool') {
    const inner = unwrapString(args?.ToolName ?? args?.toolName ?? args?.tool_name).trim().toLowerCase();
    return inner === 'apply_edits' || inner === 'fast_apply_edits';
  }
  return false;
}

function isCommandCheckTool(toolName, args) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (lower === 'run_command' || BATCH_CHECKS_TOOL_NAMES.has(lower)) return true;
  if (lower === 'call_mcp_tool') {
    const inner = unwrapString(args?.ToolName ?? args?.toolName ?? args?.tool_name).trim().toLowerCase();
    return inner === 'run_checks' || inner === 'fast_run_checks';
  }
  return false;
}

/**
 * 在写工具落盘前抢先封存已完成的在途测试回执，避免写后快照变化导致无法封存。
 */
export function sealBeforeWorkspaceWrite(payload, toolName, args, ctx) {
  if (!isWriteTool(toolName, args)) return;
  sealWorkspaceTestReceipts(payload, ctx);
}

/**
 * PreToolUse 统一测试命令护栏：
 * 1) 先封存此前已完成测试；
 * 2) 拦截同快照/纯升版/少量增量下的不必要重复全量测试（首次温和拦停，重发或 #force-test 放行）；
 * 3) 日常开发期误用全量/T2 时引导改用 T0/T1（首次温和拦停，重发或 #full-test 放行）；
 * 4) 对放行的可复用测试命令登记 pendingRun。
 */
export function evaluateTestCommandPreToolUse(payload, toolName, args, ctx, { getHierarchy } = {}) {
  try {
    const tcCfg = getTestCraftConfig(ctx);
    if (!tcCfg.enabled) return null;
    if (!isCommandCheckTool(toolName, args)) return null;

    const extracted = extractCheckCommandsFromToolCall(toolName, args);
    if (!extracted || !extracted.items.length) return null;

    const wsRoot = resolveWorkspaceRoot(payload, ctx);
    const dataDir = ctx?.dataDir;
    const conversationId = String(payload?.conversationId || '').trim();
    if (!wsRoot || !dataDir) return null;

    // 第一步：在判定新命令前先封存此前已完成的测试回执
    sealWorkspaceTestReceipts(payload, ctx);

    const loaded = loadTestTiers(wsRoot);
    const contract = loaded.valid ? loaded.config : null;

    const classifiedItems = extracted.items
      .map((item) => ({
        ...item,
        cls: classifyTestCommand(item.command, contract)
      }))
      .filter((item) => item.cls.isTest);

    if (!classifiedItems.length) return null;

    const now = ctx.now ?? Date.now();
    const lastUserInput = String(payload?.lastUserInput || '');
    // 逃生口仅认用户明确输入，禁止命令字符串自写注释绕过护栏
    const forceBypass =
      hasEscapeHatch(lastUserInput, '#force-test') ||
      hasEscapeHatch(lastUserInput, '#full-test') ||
      hasEscapeHatch(lastUserInput, '#skip-test-craft');
    const silentActive = isSilentActive(now, { dataDir });
    const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
    const isChild = Boolean(hierarchy?.self?.isChild);
    const callId = toolCallKey(
      payload?.toolCall?.id ?? payload?.toolCall?.tool_call_id ?? payload?.toolCall?.toolCallId ?? payload?.toolCallId
    );

    let cachedSnapshot = null;
    const getSnapshot = () => {
      if (cachedSnapshot === null) {
        cachedSnapshot = captureWorkspaceSnapshot(wsRoot);
      }
      return cachedSnapshot;
    };

    // 第二步：先检查回执复用护栏（状态 A / B / C），覆盖 full / t1 / t2
    if (tcCfg.receiptReuseEnabled && !forceBypass && conversationId) {
      for (const item of classifiedItems) {
        const { cls } = item;
        if (!cls.reusable || !['full', 't1', 't2'].includes(cls.tier)) continue;
        // Swarm worker 仅拦状态 A（完全相同快照白烧全量），不干扰其正常的阶段验证职责
        const snap = getSnapshot();
        if (!snap?.ok) continue;
        const verdict = findBestReceiptVerdict(wsRoot, cls, {
          dataDir,
          now,
          ttlMs: tcCfg.receiptTtlMs,
          maxLocalDeltaFiles: contract?.release?.maxLocalDeltaFiles ?? tcCfg.maxLocalDeltaFiles,
          testTiersConfig: contract,
          currentSnapshot: snap
        });
        if (!verdict || !['A', 'B', 'C'].includes(verdict.state)) continue;
        if (isChild && verdict.state !== 'A') continue;

        const retryKey = `${conversationId}::testCraftReceiptRetry::${shortHash(`${cls.normalizedCommand}|${verdict.currentDigest}`)}`;
        const prevRetry = getStateKey(retryKey, { dataDir, now });
        if (prevRetry && now - Number(prevRetry.at || 0) <= RETRY_WINDOW_MS) {
          continue;
        }

        if (silentActive) {
          appendEvent({
            ts: now,
            event: 'PreToolUse',
            rule: `test_receipt_reuse_state_${verdict.state.toLowerCase()}`,
            action: 'silent_skip',
            conversationId,
            target: cls.normalizedCommand.slice(0, 120),
            reason: `临时静默期内已跳过测试回执复用拦截（状态 ${verdict.state}）`
          }, { dataDir });
          continue;
        }

        markStateKey(retryKey, { at: now, state: verdict.state }, { dataDir, now });
        const r = verdict.receipt;
        const ageLabel = formatAgeMinutes(verdict.ageMs);
        let reason = '';
        if (verdict.state === 'A') {
          reason = [
            `【天工测试回执复用·零改动】当前工作树与 ${ageLabel}通过的 \`${r.command}\`（${r.tests.passed}/${r.tests.total} 通过，0 跳过）快照完全一致，零代码改动。`,
            '- 可直接复用该验证回执，无需重复耗费时间重跑全量；若确需强制重跑，直接重发相同命令一次或在消息中附 `#force-test` 即可放行。'
          ].join('\n');
        } else if (verdict.state === 'B') {
          const smokeCmd = contract?.release?.verifyCommand ||
            resolveSuggestedAlternative(contract, verdict.changedPaths, 't0') ||
            '项目构建 + 快速冒烟 / 版本一致性校验';
          reason = [
            `【天工测试回执复用·纯发版元数据】自 ${ageLabel}通过 \`${r.command}\`（${r.tests.passed}/${r.tests.total} 通过）后，仅改动了文档与版本号元数据（${verdict.changedPaths.slice(0, 6).join('、')}），依赖、脚本与业务代码零变动。`,
            `- 建议跳过全量重跑，改跑：\`${smokeCmd}\`；若确需全量重跑，直接重发相同命令一次或附 \`#force-test\` 即可放行。`
          ].join('\n');
        } else {
          const incCmd = resolveSuggestedAlternative(contract, verdict.localCode, 't1') ||
            resolveSuggestedAlternative(contract, verdict.localCode, 't0') ||
            '受影响域增量/定向测试';
          reason = [
            `【天工测试回执复用·局部增量】自 ${ageLabel}通过 \`${r.command}\`（${r.tests.passed}/${r.tests.total} 通过）后，仅改动 ${verdict.localCode.length} 个非核心文件（${verdict.localCode.join('、')}）。`,
            `- 建议改跑受影响增量测试替代全量：\`${incCmd}\`；若确需全量重跑，直接重发相同命令一次或附 \`#force-test\` 即可放行。`
          ].join('\n');
        }

        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: `test_receipt_reuse_state_${verdict.state.toLowerCase()}`,
          action: 'deny',
          conversationId,
          target: cls.normalizedCommand.slice(0, 120),
          reason: `命中回执复用状态 ${verdict.state}（上次通过 ${r.tests.passed}/${r.tests.total}），已首次温和拦截`
        }, { dataDir });

        return { decision: 'deny', reason };
      }
    }

    // 第三步：日常开发期误跑全量/T2 引导（仅顶层会话、存在有效 docs/test-tiers.json 且无发布/全量意图）
    if (tcCfg.dailyFullGuardEnabled && !isChild && !forceBypass && contract && conversationId && !RELEASE_OR_FULL_INTENT_RE.test(lastUserInput)) {
      const hasFasterTier = Boolean(contract.tiers?.t0?.command || contract.tiers?.t0?.filterTemplate || contract.tiers?.t1?.command);
      if (hasFasterTier) {
        for (const item of classifiedItems) {
          const { cls } = item;
          if (cls.tier !== 'full' && cls.tier !== 't2') continue;
          const snap = getSnapshot();
          if (!snap?.ok) continue;
          const changedFiles = snap.files || [];
          // 改动触及全局配置/构建脚本，或恰好命中该 T2 专项触发路径时直接放行
          const touchesGlobal = changedFiles.some((f) => GLOBAL_DAILY_PATH_RE.test(f));
          if (touchesGlobal) continue;
          const matched = matchTestTiersForPaths(contract, changedFiles);
          if (cls.tier === 't2' && matched.t2Triggered.some((t) =>
            (Array.isArray(cls.scopes) && cls.scopes.includes(t.name)) ||
            t.name === cls.scope ||
            normalizeCmdKey(t.command) === cls.normalizedCommand
          )) continue;
          // 改动全是代码且文件数大（>8）可能确属大范围重构，放行不打扰
          const nonDocChanged = changedFiles.filter((f) => !isPureDocPath(f));
          if (nonDocChanged.length > 8) continue;

          const retryKey = `${conversationId}::testCraftDailyRetry::${shortHash(`${cls.normalizedCommand}|${snap.digest}`)}`;
          const prevRetry = getStateKey(retryKey, { dataDir, now });
          if (prevRetry && now - Number(prevRetry.at || 0) <= RETRY_WINDOW_MS) {
            continue;
          }

          if (silentActive) {
            appendEvent({
              ts: now,
              event: 'PreToolUse',
              rule: 'test_craft_daily_full_guard',
              action: 'silent_skip',
              conversationId,
              target: cls.normalizedCommand.slice(0, 120),
              reason: '临时静默期内已跳过日常全量测试分层引导'
            }, { dataDir });
            continue;
          }

          markStateKey(retryKey, { at: now, tier: cls.tier }, { dataDir, now });
          const altT0 = resolveSuggestedAlternative(contract, changedFiles, 't0');
          const altT1 = resolveSuggestedAlternative(contract, changedFiles, 't1');
          const suggestions = [];
          if (altT0) suggestions.push(`T0 快速验证：\`${altT0}\``);
          if (altT1 && altT1 !== altT0) suggestions.push(`T1 受影响域回归：\`${altT1}\``);

          const reason = [
            `【天工分层测试引导】当前项目已配置测试契约（${loaded.rel}），本次改动范围未触及全局配置或重型专项路径，日常开发建议先用分层子测试替代直接运行 \`${cls.stageCommand}\`：`,
            `- ${suggestions.join('；')}`,
            '- 若当前处于阶段合流验收或确需执行全量/专项测试，直接重发相同命令一次或在消息中附 `#full-test` 即可放行。'
          ].join('\n');

          appendEvent({
            ts: now,
            event: 'PreToolUse',
            rule: 'test_craft_daily_full_guard',
            action: 'deny',
            conversationId,
            target: cls.normalizedCommand.slice(0, 120),
            reason: `日常开发未触及全局/专项路径即运行 ${cls.tier} 命令，已首次引导改用 T0/T1`
          }, { dataDir });

          return { decision: 'deny', reason };
        }
      }
    }

    // 第四步：命令已获准放行 -> 为可复用的 full / t1 / t2 / t0 测试登记 pendingRun（含开始快照）
    // t0 仅用于失败观测与 Red->Green 证据跟踪，绝不触发 full/t1/t2 的回执复用拦截
    if (tcCfg.receiptReuseEnabled && conversationId) {
      for (const item of classifiedItems) {
        const { cls } = item;
        if (!cls.reusable || !['full', 't1', 't2', 't0'].includes(cls.tier)) continue;
        const effectiveCallId = extracted.toolKind === 'batch_checks' && callId
          ? `${callId}:${normalizeCmdKey(item.command)}`
          : callId;
        recordPendingTestRun(wsRoot, dataDir, {
          callId: effectiveCallId,
          conversationId,
          toolName: extracted.toolKind === 'batch_checks' ? 'fast_run_checks' : 'run_command',
          command: item.command,
          normalizedCommand: cls.normalizedCommand,
          cwd: item.cwd,
          tier: cls.tier,
          scope: cls.scope,
          hasFilterExclusion: cls.hasFilterExclusion,
          reusable: true
        }, { now });
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * PostToolUse 非阻断测试结果观测入口（Fail-Open）：
 * - 测试命令执行失败（非零退出或 test-results.mjs 解析出 failed > 0 / 未通过）时落盘失败观测记录；
 * - 测试命令洁净通过时探测是否形成有效 Red->Green 证据供下游消费；
 * - 绝不阻断工具调用，不产生未在 guard-rule-catalog 登记的阻断规则 ID。
 */
export function observeTestCommandPostToolUse(payload, toolName, args, toolResult, ctx) {
  const empty = { observed: false, recordedObservations: [], redToGreen: null };
  try {
    const tcCfg = getTestCraftConfig(ctx);
    if (!tcCfg.enabled) return empty;
    if (!isCommandCheckTool(toolName, args)) return empty;

    const extracted = extractCheckCommandsFromToolCall(toolName, args);
    if (!extracted || !extracted.items.length) return empty;

    const wsRoot = resolveWorkspaceRoot(payload, ctx);
    const dataDir = ctx?.dataDir;
    if (!wsRoot || !dataDir) return empty;

    const loaded = loadTestTiers(wsRoot);
    const contract = loaded.valid ? loaded.config : null;
    const now = ctx?.now ?? Date.now();
    const conversationId = String(payload?.conversationId || '').trim();
    const callId = toolCallKey(
      payload?.toolCall?.id ?? payload?.toolCall?.tool_call_id ?? payload?.toolCall?.toolCallId ?? payload?.toolCallId
    );

    const rawContent = typeof toolResult === 'string'
      ? toolResult
      : String(toolResult?.content ?? toolResult?.output ?? '');
    const explicitExit = typeof toolResult === 'object' && toolResult !== null
      ? (toolResult.exitCode ?? toolResult.exit_code ?? null)
      : null;
    const explicitError = Boolean(typeof toolResult === 'object' && toolResult !== null && (toolResult.is_error || toolResult.isError));

    const recordedObservations = [];
    let redToGreen = null;

    if (extracted.toolKind === 'run_command') {
      const cmd = extracted.items[0].command;
      const cls = classifyTestCommand(cmd, contract);
      if (!cls.isTest) return empty;
      const header = resultHeader(rawContent);
      const body = header.body || rawContent;
      const exitCode = explicitExit !== null && Number.isFinite(Number(explicitExit))
        ? Number(explicitExit)
        : (commandExitCode(body) ?? (explicitError ? 1 : 0));
      const report = body ? parseTestReport(body) : null;
      const isFailure = Boolean(
        exitCode !== 0 ||
        (report?.recognized && (report.failed > 0 || !report.ok))
      );
      if (isFailure) {
        const obs = recordTestFailureObservation(wsRoot, dataDir, {
          at: now,
          conversationId,
          callId,
          command: cmd,
          normalizedCommand: cls.normalizedCommand,
          tier: cls.tier,
          scope: cls.scope,
          exitCode,
          report,
          outputText: body.slice(0, 8000)
        }, { now, testTiersConfig: contract });
        if (obs) recordedObservations.push(obs);
      } else if (
        exitCode === 0 &&
        !commandSkipped(body, report) &&
        report?.recognized &&
        report?.ok &&
        report.total > 0 &&
        report.failed === 0 &&
        report.skipped === 0 &&
        report.cancelled === 0 &&
        report.pending === 0
      ) {
        const currentPass = {
          at: now,
          conversationId,
          command: cmd,
          normalizedCommand: cls.normalizedCommand,
          tier: cls.tier,
          scope: cls.scope,
          hasFilterExclusion: cls.hasFilterExclusion,
          tests: {
            total: report.total,
            passed: report.passed,
            failed: report.failed,
            skipped: report.skipped,
            cancelled: report.cancelled,
            pending: report.pending,
            ok: true
          }
        };
        if (callId && tcCfg.receiptReuseEnabled) {
          sealTestReceipt(wsRoot, dataDir, callId, {
            exitCode: 0,
            skipped: false,
            report,
            completedAt: now
          }, { now });
        }
        redToGreen = detectRedToGreenEvidence(wsRoot, dataDir, {
          now,
          conversationId,
          currentPass
        });
      }
      return {
        observed: recordedObservations.length > 0 || Boolean(redToGreen?.detected),
        recordedObservations,
        redToGreen
      };
    }

    if (extracted.toolKind === 'batch_checks') {
      const header = resultHeader(rawContent);
      const entryObj = typeof toolResult === 'object' && toolResult !== null
        ? { status: explicitError ? 'ERROR' : 'DONE', ...toolResult, content: rawContent }
        : { status: 'DONE', content: rawContent };
      const batchDetailsByCmd = extractBatchCheckOutcomesByCommand(header.body || rawContent, entryObj, extracted.items);
      const receipts = parseBatchCheckReceipts({
        args: extracted.batchArgs,
        header,
        entry: entryObj,
        at: now,
        completedAt: now,
        readFields: (text) => {
          const parsed = parseTestReport(text);
          return {
            skipped: commandSkipped(text, parsed),
            tests: parsed.recognized ? parsed : undefined,
            snippet: String(text || '').slice(0, 2000)
          };
        }
      });
      for (const rcpt of receipts) {
        const cls = classifyTestCommand(rcpt.command, contract);
        if (!cls.isTest) continue;
        const effectiveCallId = callId ? `${callId}:${normalizeCmdKey(rcpt.command)}` : '';
        const detail = batchDetailsByCmd.get(normalizeCmdKey(rcpt.command));
        const sectionOutput = detail?.output || rcpt.snippet || '';
        const detailReport = !rcpt.tests && sectionOutput ? parseTestReport(sectionOutput) : null;
        const report = rcpt.tests || (detailReport?.recognized ? detailReport : null);
        const itemActuallyFailed = detail ? (detail.status !== 'PASS' && detail.status !== 'SKIP') : !rcpt.passed;
        const isFailure = Boolean(
          itemActuallyFailed ||
          (report?.recognized && (report.failed > 0 || !report.ok))
        );
        if (isFailure) {
          const obs = recordTestFailureObservation(wsRoot, dataDir, {
            at: now,
            conversationId,
            callId: effectiveCallId,
            command: rcpt.command,
            normalizedCommand: cls.normalizedCommand,
            tier: cls.tier,
            scope: cls.scope,
            exitCode: detail ? detail.exitCode : (rcpt.passed ? 0 : 1),
            report,
            outputText: String(sectionOutput).slice(0, 8000)
          }, { now, testTiersConfig: contract });
          if (obs) recordedObservations.push(obs);
        } else if (
          rcpt.passed &&
          !rcpt.skipped &&
          report?.recognized &&
          report?.ok &&
          report.total > 0 &&
          report.failed === 0 &&
          report.skipped === 0 &&
          report.cancelled === 0 &&
          report.pending === 0
        ) {
          if (effectiveCallId && tcCfg.receiptReuseEnabled) {
            sealTestReceipt(wsRoot, dataDir, effectiveCallId, {
              exitCode: 0,
              skipped: false,
              report,
              completedAt: now
            }, { now });
          }
          const candidateR2G = detectRedToGreenEvidence(wsRoot, dataDir, {
            now,
            conversationId,
            currentPass: {
              at: now,
              conversationId,
              command: rcpt.command,
              normalizedCommand: cls.normalizedCommand,
              tier: cls.tier,
              scope: cls.scope,
              hasFilterExclusion: cls.hasFilterExclusion,
              tests: {
                total: report.total,
                passed: report.passed,
                failed: report.failed,
                skipped: report.skipped,
                cancelled: report.cancelled,
                pending: report.pending,
                ok: true
              }
            }
          });
          if (!redToGreen || candidateR2G.detected) redToGreen = candidateR2G;
        }
      }
      return {
        observed: recordedObservations.length > 0 || Boolean(redToGreen?.detected),
        recordedObservations,
        redToGreen
      };
    }

    return empty;
  } catch {
    return empty;
  }
}
