/**
 * 天工跨宿主轻量质量与工艺版统一事件引擎（Claude 桌面端 / OpenAI Codex 桌面端共用）
 * - 串联：安全围栏（safety-fence）、提交前仓库卫生（repo-hygiene）、日常独立审查（daily-review）、
 *   实机流程验证（live-verification）与按需唤醒（UI Craft / CodeGraph）
 * - 零 AG 私有 SQLite 依赖，零 Sidecar，全链路 Fail-Open
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { loadTestTiers } from '../core/test-tiers.mjs';
import {
  HYGIENE_SEVERITIES,
  auditWorkspaceHygiene,
  collectGitCommitFiles,
  formatHygieneFindings
} from '../core/repo-hygiene-audit.mjs';
import { hasEscapeHatch } from '../modules/quota-guard/escape-hatch.mjs';
import { isFrontendUiPath } from '../modules/quota-guard/helpers.mjs';
import { isSubstantiveCodePath } from '../modules/quota-guard/live-verification-guard.mjs';
import { inspectGitCommitTargets } from '../modules/quota-guard/repo-hygiene-guard.mjs';
import { evaluateSafetyFence } from '../modules/quota-guard/safety-fence.mjs';
import { evaluatePortableDailyReview } from './daily-review-core.mjs';
import { loadGuardSettings, resolveGuardDataDir, toCompatCoreSettings } from './guard-settings.mjs';
import {
  detectReadOnlyReviewSignal,
  detectVerificationSignal,
  extractFrontendReadPathsFromTool,
  extractWriteTargetsFromTool,
  isShellToolName,
  isToolResponseFailure,
  readSessionLedger,
  toClassifiablePath,
  updateSessionLedger
} from './ledger.mjs';
import { evaluatePortableLiveVerification } from './live-verification-core.mjs';
import {
  evaluateFileTrailUiCraftAwakening,
  evaluatePortableCodegraphAwakening,
  evaluatePortableKbAwakening,
  evaluatePromptUiCraftAwakening
} from './on-demand-core.mjs';

const STOP_DRAFT_RETENTION_NOTICE =
  '- 收尾回复完整性提醒：被 Stop 门禁拦截的前一条草稿回复可能已被折叠；完成门禁要求最终收尾时，请务必将对用户原问题的完整解答与结论呈现在最终回复中，勿仅简写「补审/验证已完成」。';

function isSubagentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.is_subagent === true || payload.isSubagent === true) return true;
  if (payload.parent_session_id || payload.parentSessionId) return true;
  if (payload.agent_id && payload.session_id && payload.agent_id !== payload.session_id) return true;
  if (String(payload.source || '').toLowerCase() === 'subagent') return true;
  return false;
}

const MAX_GIT_STATUS_FILES = 300;

function toEnginePathKey(p) {
  const n = String(p || '').trim().replace(/\\/g, '/');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function readGitStatusSnapshot(cwd) {
  if (!cwd || !existsSync(cwd)) return { ok: false, repoRoot: '', files: [] };
  try {
    const repoRoot = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (!repoRoot) return { ok: false, repoRoot: '', files: [] };
    const statusText = execFileSync('git', ['-c', 'core.quotepath=false', '-C', repoRoot, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const files = parseGitStatusSubstantiveFiles(statusText, repoRoot);
    if (files.length > MAX_GIT_STATUS_FILES) {
      return { ok: false, repoRoot: resolve(repoRoot).replace(/\\/g, '/'), files: [] };
    }
    return {
      ok: true,
      repoRoot: resolve(repoRoot).replace(/\\/g, '/'),
      files
    };
  } catch {
    return { ok: false, repoRoot: '', files: [] };
  }
}

function parseGitStatusSubstantiveFiles(statusText, repoRoot) {
  const out = [];
  if (!statusText || !repoRoot) return out;
  for (const line of String(statusText).split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let rel = line.slice(3).trim().replace(/^"+|"+$/g, '');
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim().replace(/^"+|"+$/g, '');
    if (!rel || !isSubstantiveCodePath(rel)) continue;
    out.push(resolve(repoRoot, rel).replace(/\\/g, '/'));
  }
  return out;
}

const READONLY_SHELL_CMD_RE = /^\s*(?:git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(?:status|diff|log|show|branch|rev-parse|ls-files|remote|tag)\b|(?:ls|dir|pwd|cat|type|head|tail|wc|which|where|whoami|rg|grep|findstr|Get-Content|Get-ChildItem|Select-String|Get-Location)\b)/i;

function isLikelyReadOnlyShellCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return true;
  // 含换行多命令、任意管道、输出重定向、写入参数或多段串接时保守按可能写入处理
  if (/[\r\n]|[><|]|&&|;|--output(?:=|\s)|\b(?:tee|Tee-Object|Set-Content|Add-Content|Out-File)\b/i.test(s)) {
    return false;
  }
  return READONLY_SHELL_CMD_RE.test(s);
}

function extractShellCommandFromPayload(payload) {
  const input = payload?.tool_input ?? payload?.toolInput ?? payload?.args ?? {};
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return '';
  return String(input.command ?? input.CommandLine ?? input.cmd ?? '');
}

function buildHygieneBlockFingerprint(findings) {
  const raw = findings
    .map((f) => `${f.code}|${f.file}|${f.line}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function loadSessionRulesText(runtimePaths) {
  try {
    const p = runtimePaths?.sessionRulesPath;
    if (p && existsSync(p)) {
      return readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
    }
  } catch {
    // Fail-Open
  }
  return '';
}

function evaluatePortableRepoHygieneCommit({
  targets,
  lastUserPrompt,
  ledger,
  guardSettings,
  compatSettings,
  runtimePaths
}) {
  const rh = guardSettings?.repoHygiene;
  if (!guardSettings?.enabled || !rh?.enabled || rh.commitGateEnabled === false) {
    return { blocked: false, commitFiles: [] };
  }
  if (hasEscapeHatch(String(lastUserPrompt || ''), '#skip-hygiene')) {
    return { blocked: false, commitFiles: [] };
  }

  const maxIntercepts = Number(rh.maxInterceptsPerBatch || 1);
  const roots = new Map();
  const seen = new Set();
  const allCommitFiles = [];

  for (const target of targets) {
    if (!target.repoPath || !existsSync(target.repoPath)) continue;
    const sig = JSON.stringify(target);
    if (seen.has(sig)) continue;
    seen.add(sig);

    const { workspaceRoot, files, stagedBlobs, usedStaged } = collectGitCommitFiles(target, roots);
    if (!files.length) continue;
    for (const f of files) {
      allCommitFiles.push(resolve(workspaceRoot, f).replace(/\\/g, '/'));
    }

    const report = auditWorkspaceHygiene(files, {
      workspaceRoot,
      settings: compatSettings,
      stagedBlobs
    });
    if (!report || report.blockCount === 0) continue;

    const blockFindings = report.findings.filter((f) => f.severity === HYGIENE_SEVERITIES.BLOCK);
    if (blockFindings.length === 0) continue;

    const wsHash = createHash('sha256')
      .update(resolve(workspaceRoot).replace(/\\/g, '/').toLowerCase())
      .digest('hex')
      .slice(0, 12);
    const fpHash = buildHygieneBlockFingerprint(blockFindings);
    const dedupeKey = `repoHygiene::commit::${wsHash}::${fpHash}`;
    const prevCount = Number(ledger?.notified?.[dedupeKey]?.count || 0);
    if (prevCount >= maxIntercepts) continue;

    const nextCount = prevCount + 1;
    const blockText = formatHygieneFindings(report, { maxItems: 8, includeWarnings: false });
    const wsCli = resolve(workspaceRoot).replace(/\\/g, '/');
    const cliModeFlag = usedStaged ? '--staged' : '--git-diff';
    const recheckCmd = runtimePaths?.hygieneAuditCliPath
      ? `node "${runtimePaths.hygieneAuditCliPath}" --workspace "${wsCli}" ${cliModeFlag} --text`
      : '';

    const reasonLines = [
      `【天工仓库卫生门禁·提交前拦截】检测到 ${report.blockCount} 项高置信阻塞缺陷${report.warnCount > 0 ? `（另含 ${report.warnCount} 项警告）` : ''}，已拦截本次 git commit（第 ${nextCount}/${maxIntercepts} 次拦截）：`,
      blockText,
      recheckCmd ? `- ${usedStaged ? '暂存区复测' : '工作区复测'}：${recheckCmd}` : '',
      '- 请修复上述阻塞项并重新暂存后再提交；如确认为误报需单次放行，请在用户消息中附带 #skip-hygiene。'
    ].filter(Boolean);

    return {
      blocked: true,
      dedupeKey,
      reason: redactCredentialText(reasonLines.join('\n')),
      commitFiles: allCommitFiles
    };
  }

  return { blocked: false, commitFiles: allCommitFiles };
}

/**
 * 统一跨宿主钩子事件调度入口
 *
 * @param {'claude' | 'codex'} host
 * @param {'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop'} eventName
 * @param {object} payload 宿主原始 stdin JSON 载荷
 * @param {{
 *   dataDir?: string,
 *   settingsPath?: string,
 *   settings?: object,
 *   now?: number,
 *   injectSessionRules?: boolean,
 *   runtimePaths?: {
 *     runtimeRoot?: string,
 *     sessionRulesPath?: string,
 *     uiCraftSkillPath?: string,
 *     reviewSkillPath?: string,
 *     uiAuditCliPath?: string,
 *     hygieneAuditCliPath?: string,
 *     verificationCliPath?: string
 *   }
 * }} options
 * @returns {{ action: 'allow' | 'block', reason?: string, additionalContext?: string }}
 */
export function handlePortableHookEvent(host, eventName, payload = {}, options = {}) {
  try {
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const dataDir = resolveGuardDataDir(options);
    // 透传原始 options 给配置加载器，避免默认的 guard-data 路径遮蔽 ~/.tiangong/guard-settings.json
    const guardSettings = loadGuardSettings(options);
    if (!guardSettings.enabled) return { action: 'allow' };

    const compatSettings = toCompatCoreSettings(guardSettings);
    const cwd = String(payload?.cwd ?? payload?.workspaceRoot ?? '').trim();
    const rawSessionId = String(payload?.session_id ?? payload?.sessionId ?? '').trim();
    const sessionId = rawSessionId || `anon-${createHash('sha256').update(cwd || 'global').digest('hex').slice(0, 12)}`;
    const subagent = isSubagentPayload(payload);
    const runtimePaths = options.runtimePaths || {};
    const ledgerOpts = { dataDir, now, cwd };

    // 1. SessionStart：可选注入跨宿主规则 + 探测 .codegraph/
    if (eventName === 'SessionStart') {
      if (subagent) return { action: 'allow' };
      const contextParts = [];
      if (options.injectSessionRules) {
        const rulesText = loadSessionRulesText(runtimePaths);
        if (rulesText) contextParts.push(rulesText);
      }

      const ledger = readSessionLedger(host, sessionId, ledgerOpts);
      const cgHit = evaluatePortableCodegraphAwakening({
        host,
        cwd,
        prompt: '',
        ledger,
        guardSettings
      });
      if (cgHit) {
        contextParts.push(cgHit.text);
        updateSessionLedger(host, sessionId, (l) => {
          l.notified[cgHit.dedupeKey] = { count: 1, ts: now };
        }, ledgerOpts);
      } else {
        // 确保账本记录当前 cwd
        updateSessionLedger(host, sessionId, () => true, ledgerOpts);
      }

      return contextParts.length > 0
        ? { action: 'allow', additionalContext: contextParts.join('\n\n') }
        : { action: 'allow' };
    }

    // 2. UserPromptSubmit：记录本轮用户指令与逃生口 + UI Craft 意图唤醒 + CodeGraph 补探测
    if (eventName === 'UserPromptSubmit') {
      if (subagent) return { action: 'allow' };
      const prompt = String(payload?.prompt ?? payload?.lastUserInput ?? '');
      const turnStartSnap = readGitStatusSnapshot(cwd);

      const ledger = updateSessionLedger(host, sessionId, (l) => {
        l.turnSeq = Number(l.turnSeq || 0) + 1;
        l.lastUserPrompt = redactCredentialText(prompt).slice(0, 8192);
        l.turnRanShell = false;
        l.lastShellToolAt = 0;
        l.lastMutatingShellAt = 0;
        l.turnStartGitOk = turnStartSnap.ok;
        l.turnStartGitFiles = turnStartSnap.ok ? turnStartSnap.files.map((p) => redactCredentialText(p)) : [];
      }, ledgerOpts);

      const contextParts = [];
      const uiHit = evaluatePromptUiCraftAwakening({
        host,
        cwd,
        prompt,
        ledger,
        guardSettings,
        runtimePaths
      });
      if (uiHit) {
        contextParts.push(uiHit.text);
        updateSessionLedger(host, sessionId, (l) => {
          l.notified[uiHit.dedupeKey] = { count: 1, ts: now };
        }, ledgerOpts);
      }

      const cgHit = evaluatePortableCodegraphAwakening({
        host,
        cwd,
        prompt,
        ledger,
        guardSettings
      });
      if (cgHit) {
        contextParts.push(cgHit.text);
        updateSessionLedger(host, sessionId, (l) => {
          l.notified[cgHit.dedupeKey] = { count: 1, ts: now };
        }, ledgerOpts);
      }

      const kbHit = evaluatePortableKbAwakening({ host, cwd, prompt, guardSettings, runtimePaths });
      if (kbHit) {
        contextParts.push(kbHit.text);
      }

      return contextParts.length > 0
        ? { action: 'allow', additionalContext: contextParts.join('\n\n') }
        : { action: 'allow' };
    }

    // 3. PreToolUse：事中安全围栏 + git commit 双硬闸（仓库卫生 + 日常代码审查）
    if (eventName === 'PreToolUse') {
      const toolName = String(payload?.tool_name ?? payload?.toolName ?? '');
      if (!isShellToolName(toolName)) return { action: 'allow' };

      const commandText = extractShellCommandFromPayload(payload);
      if (!commandText || !commandText.trim()) return { action: 'allow' };

      const ledger = readSessionLedger(host, sessionId, ledgerOpts);
      const lastUserPrompt = String(payload?.lastUserInput ?? ledger.lastUserPrompt ?? '');

      // 3.1 事中安全围栏（子代理亦受保护）
      if (guardSettings.safetyFence.enabled) {
        const sfPayload = {
          conversationId: `${host}:${sessionId}`,
          cwd,
          workspaceRoot: cwd,
          workspacePaths: cwd ? [cwd] : [],
          lastUserInput: lastUserPrompt
        };
        const sfArgs = { command: commandText, cwd };
        const sfDecision = evaluateSafetyFence(sfPayload, sfArgs, {
          settings: compatSettings,
          dataDir,
          now
        });
        if (sfDecision && (sfDecision.decision === 'deny' || sfDecision.decision === 'force_ask')) {
          const reason = sfDecision.decision === 'force_ask'
            ? `${sfDecision.reason}\n请先向用户确认该高危 Git 操作风险，待用户在下条消息附带 #allow-danger 后再执行。`
            : sfDecision.reason;
          return { action: 'block', reason: redactCredentialText(reason) };
        }
      }

      if (subagent) return { action: 'allow' };

      // 3.2 检测是否为 git commit 命令
      const commitTargets = inspectGitCommitTargets(commandText, cwd || process.cwd());
      if (commitTargets.length === 0) return { action: 'allow' };

      // 3.3 提交前仓库卫生门禁
      const hygieneRes = evaluatePortableRepoHygieneCommit({
        targets: commitTargets,
        lastUserPrompt,
        ledger,
        guardSettings,
        compatSettings,
        runtimePaths
      });
      if (hygieneRes.blocked) {
        updateSessionLedger(host, sessionId, (l) => {
          const prev = Number(l.notified[hygieneRes.dedupeKey]?.count || 0);
          l.notified[hygieneRes.dedupeKey] = { count: prev + 1, ts: now };
        }, ledgerOpts);
        return { action: 'block', reason: hygieneRes.reason };
      }

      // 3.4 提交前日常独立代码审查门禁
      const reviewRes = evaluatePortableDailyReview({
        host,
        exitKind: 'commit',
        cwd: commitTargets[0]?.repoPath || cwd,
        lastUserPrompt,
        ledger,
        guardSettings,
        compatSettings,
        runtimePaths,
        commitFiles: hygieneRes.commitFiles
      });
      if (reviewRes.blocked) {
        updateSessionLedger(host, sessionId, (l) => {
          const prev = Number(l.notified[reviewRes.dedupeKey]?.count || 0);
          l.notified[reviewRes.dedupeKey] = { count: prev + 1, ts: now };
        }, ledgerOpts);
        return { action: 'block', reason: reviewRes.reason };
      }

      return { action: 'allow' };
    }

    // 4. PostToolUse：轻量轨迹记账 + 前端文件轨迹补唤醒 UI Craft
    if (eventName === 'PostToolUse') {
      if (subagent) return { action: 'allow' };
      const toolName = String(payload?.tool_name ?? payload?.toolName ?? '');
      const toolInput = payload?.tool_input ?? payload?.toolInput ?? {};
      const toolResponse = payload?.tool_response ?? payload?.toolResponse ?? '';

      const writeTargets = extractWriteTargetsFromTool(toolName, toolInput, toolResponse, cwd);
      const frontendReadPaths = extractFrontendReadPathsFromTool(toolName, toolInput, cwd);
      const reviewSignal = detectReadOnlyReviewSignal(toolName, toolInput, toolResponse);
      const ranShell = isShellToolName(toolName);
      let t3EntryPoints = [];
      if (cwd && ranShell) {
        try {
          const loaded = loadTestTiers(cwd);
          const eps = loaded?.valid ? loaded.config?.tiers?.t3?.entryPoints : null;
          if (Array.isArray(eps)) {
            t3EntryPoints = eps;
          }
        } catch {
          // Fail-Open
        }
      }
      const verifySignal = detectVerificationSignal(
        toolName,
        toolInput,
        toolResponse,
        t3EntryPoints.length > 0 ? { t3EntryPoints } : null
      );
      const shellCmd = ranShell ? extractShellCommandFromPayload(payload) : '';
      const succeededGitCommit = Boolean(
        ranShell &&
        shellCmd &&
        !isToolResponseFailure(toolResponse, { isShell: true }) &&
        inspectGitCommitTargets(shellCmd, cwd || process.cwd()).length > 0
      );
      const isMutatingShell = Boolean(
        ranShell &&
        !succeededGitCommit &&
        !reviewSignal &&
        !verifySignal &&
        !isLikelyReadOnlyShellCommand(shellCmd)
      );

      const matchedFrontendPaths = [];
      for (const w of writeTargets) {
        if (isFrontendUiPath(toClassifiablePath(w.path, cwd))) matchedFrontendPaths.push(w.path);
      }
      for (const p of frontendReadPaths) matchedFrontendPaths.push(p);

      let updatedLedger = null;
      if (writeTargets.length > 0 || frontendReadPaths.length > 0 || reviewSignal || verifySignal || ranShell) {
        updatedLedger = updateSessionLedger(host, sessionId, (l) => {
          const turnSeq = Number(l.turnSeq || 0);
          if (ranShell) {
            l.turnRanShell = true;
            l.lastShellToolAt = now;
            if (isMutatingShell) {
              l.lastMutatingShellAt = now;
            }
            if (succeededGitCommit) {
              l.lastCommitAt = now;
            }
          }

          let hadSubstantive = false;
          for (const w of writeTargets) {
            const classifiable = toClassifiablePath(w.path, cwd);
            const substantive = isSubstantiveCodePath(classifiable);
            const frontend = isFrontendUiPath(classifiable);
            l.writes.push({
              ts: now,
              turnSeq,
              path: w.path,
              substantive,
              frontend,
              estimatedLines: w.estimatedLines
            });
            if (substantive) hadSubstantive = true;
          }
          if (hadSubstantive) {
            l.lastSubstantiveWriteAt = now;
            l.lastSubstantiveWriteTurnSeq = turnSeq;
            l.writeEpoch = Number(l.writeEpoch || 0) + 1;
          }

          for (const p of frontendReadPaths) {
            if (!l.frontendReads.includes(p)) l.frontendReads.push(p);
          }

          if (reviewSignal) {
            l.reviews.push({ ts: now, turnSeq, tool: reviewSignal.tool, summary: reviewSignal.summary });
            l.lastReadOnlyReviewAt = now;
          }

          if (verifySignal) {
            l.verifications.push({ ts: now, turnSeq, kind: verifySignal.kind, label: verifySignal.label });
            if (verifySignal.kind === 'live') l.lastLiveVerifyAt = now;
            else if (verifySignal.kind === 'secondary') l.lastSecondaryVerifyAt = now;
            else if (verifySignal.kind === 'build_or_unit') l.lastBuildOrUnitAt = now;
          }
        }, ledgerOpts);
      }

      if (matchedFrontendPaths.length > 0) {
        const ledgerForUi = updatedLedger || readSessionLedger(host, sessionId, ledgerOpts);
        const uiHit = evaluateFileTrailUiCraftAwakening({
          host,
          cwd,
          matchedUiPaths: matchedFrontendPaths,
          prompt: ledgerForUi.lastUserPrompt || '',
          ledger: ledgerForUi,
          guardSettings,
          runtimePaths
        });
        if (uiHit) {
          updateSessionLedger(host, sessionId, (l) => {
            l.notified[uiHit.dedupeKey] = { count: 1, ts: now };
          }, ledgerOpts);
          return { action: 'allow', additionalContext: uiHit.text };
        }
      }

      return { action: 'allow' };
    }

    // 5. Stop：防死循环护栏 + 联合检查日常审查与实机流程验证兜底门禁
    if (eventName === 'Stop') {
      if (subagent) return { action: 'allow' };
      if (payload?.stop_hook_active === true) return { action: 'allow' };

      let ledger = readSessionLedger(host, sessionId, ledgerOpts);

      // 若本轮执行过 Shell 命令（含先 Edit 后再用 Shell/脚本改其他文件），在起止快照均有效时按仓库根精确对比补录新脏文件
      if (
        ledger.turnRanShell &&
        ledger.turnStartGitOk === true &&
        cwd
      ) {
        const currentSnap = readGitStatusSnapshot(cwd);
        if (currentSnap.ok) {
          const curTurnSeq = Number(ledger.turnSeq || 0);
          const beforeSet = new Set(
            (Array.isArray(ledger.turnStartGitFiles) ? ledger.turnStartGitFiles : []).map(toEnginePathKey)
          );
          const loggedKeys = new Set(
            (Array.isArray(ledger.writes) ? ledger.writes : [])
              .filter((w) => Number(w.turnSeq || 0) === curTurnSeq && w.path)
              .map((w) => toEnginePathKey(w.path))
          );
          const newlyDirty = currentSnap.files.filter((f) => {
            const k = toEnginePathKey(f);
            return !beforeSet.has(k) && !loggedKeys.has(k);
          });
          if (newlyDirty.length > 0) {
            let latestDirtyMtimeMs = 0;
            for (const f of newlyDirty) {
              try {
                const mt = Math.trunc(statSync(f).mtimeMs);
                if (Number.isFinite(mt) && mt > latestDirtyMtimeMs) latestDirtyMtimeMs = mt;
              } catch {
                // 已删除或暂不可 stat 时忽略，回退命令时间戳
              }
            }
            const lastMutatingAt = Number(ledger.lastMutatingShellAt || 0);
            // 仅在文件 mtime 与传入时钟同源（非回放/历史合成时钟）时比对落盘先后；
            // 若无显式写命令或新脏文件落盘晚于最近显式写命令（说明后续形似验证/脚本的命令实际改动了源码），则按当前时刻使旧审查与误记验证失效
            const sameClockMtime = latestDirtyMtimeMs > 0 && latestDirtyMtimeMs <= now + 5000;
            const wroteAfterLastMutating = sameClockMtime && lastMutatingAt > 0 && latestDirtyMtimeMs > lastMutatingAt;
            const shellWriteTs = (lastMutatingAt > 0 && !wroteAfterLastMutating) ? lastMutatingAt : now;
            ledger = updateSessionLedger(host, sessionId, (l) => {
              const turnSeq = Number(l.turnSeq || 0);
              for (const f of newlyDirty) {
                l.writes.push({
                  ts: shellWriteTs,
                  turnSeq,
                  path: f,
                  substantive: true,
                  frontend: isFrontendUiPath(toClassifiablePath(f, currentSnap.repoRoot)),
                  estimatedLines: 1
                });
              }
              l.lastSubstantiveWriteAt = Math.max(Number(l.lastSubstantiveWriteAt || 0), shellWriteTs);
              l.lastSubstantiveWriteTurnSeq = turnSeq;
              l.writeEpoch = Number(l.writeEpoch || 0) + 1;
            }, ledgerOpts);
          }
        }
      }

      const lastUserPrompt = String(payload?.lastUserInput ?? ledger.lastUserPrompt ?? '');
      const lastAssistantMessage = String(payload?.last_assistant_message ?? payload?.lastAssistantMessage ?? '');

      const reviewRes = evaluatePortableDailyReview({
        host,
        exitKind: 'stop',
        cwd,
        lastUserPrompt,
        ledger,
        guardSettings,
        compatSettings,
        runtimePaths
      });

      const verifyRes = evaluatePortableLiveVerification({
        host,
        cwd,
        lastUserPrompt,
        lastAssistantMessage,
        ledger,
        guardSettings
      });

      const reasons = [];
      const keysToMark = [];
      if (reviewRes.blocked) {
        reasons.push(reviewRes.reason);
        if (reviewRes.dedupeKey) keysToMark.push(reviewRes.dedupeKey);
      }
      if (verifyRes.blocked) {
        reasons.push(verifyRes.reason);
        if (verifyRes.dedupeKey) keysToMark.push(verifyRes.dedupeKey);
      }

      if (reasons.length === 0) return { action: 'allow' };

      updateSessionLedger(host, sessionId, (l) => {
        for (const k of keysToMark) {
          const prev = Number(l.notified[k]?.count || 0);
          l.notified[k] = { count: prev + 1, ts: now };
        }
      }, ledgerOpts);

      if (reasons.length > 1) {
        reasons.unshift('本次收尾有两项缺口，请一次处理。若审查后又修改源码，请在最后一次修改后实测，再统一回复。');
      }
      reasons.push(STOP_DRAFT_RETENTION_NOTICE);

      return {
        action: 'block',
        reason: redactCredentialText(reasons.join('\n\n'))
      };
    }

    return { action: 'allow' };
  } catch {
    // 全链路 Fail-Open：绝不因内部异常阻断宿主运行
    return { action: 'allow' };
  }
}
