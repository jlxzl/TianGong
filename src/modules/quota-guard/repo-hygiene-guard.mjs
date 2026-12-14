/**
 * Quota Guard - 提交前仓库卫生与防泄露拦截门禁（PreToolUse -> run_command）
 *
 * 职责与护栏：
 * 1. 极速短路：非 git commit 命令（<0.1ms）直接放行，零文件 IO；支持识别 pwsh/cmd/bash 外壳与 git -C <path> commit。
 * 2. 分级拦截：仅当改动文件（优先 staged，无 staged 回退 git diff + untracked）命中 severity='block' 高置信硬伤时拦截提交；
 *    纯 warn 项不阻断 git commit，改由 collectReviewHygieneSummary 并轨附带至日常代码审查。
 * 3. 防死锁与精准避让：同一会话 + 工作区 + 阻断缺陷指纹按 maxInterceptsPerBatch（默认 1 次）上限去重放行；
 *    支持 #skip-hygiene 逃生口，自动豁免子会话与定时自动化任务；全链路 try/catch Fail-Open。
 */

import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAutomationHookPayload } from '../../core/host-facts.mjs';
import { resolveWorkspaceHintFromPayload } from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import {
  HYGIENE_SEVERITIES,
  auditWorkspaceHygiene,
  collectGitChangedFiles,
  formatHygieneFindings
} from '../../core/repo-hygiene-audit.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './helpers.mjs';
import {
  extractFirstProgram,
  isScratchOrTempPath,
  splitPipelineStages,
  splitShellSegments,
  tokenizeShellArgs,
  unwrapString
} from './live-verification-guard.mjs';

const GIT_VALUE_FLAGS = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'
]);

const GIT_COMMIT_VALUE_FLAGS = new Set([
  '-m', '--message', '-f', '--file', '-c', '--reedit-message', '-t', '--template',
  '--reuse-message', '--author', '--date', '--cleanup', '--fixup', '--squash',
  '--pathspec-from-file', '--trailer'
]);

const NON_COMMIT_FLAGS = new Set(['--help', '-h', '--dry-run', '--short', '--porcelain']);

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return envRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略路径探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

/**
 * 解析仓库卫生扫描 CLI 精确路径（优先 dist 产物，开发未构建前兜底源码 CLI）
 * @returns {string}
 */
export function resolveHygieneAuditCliPath() {
  const root = resolvePluginRootDir();
  const distCandidate = `${root}/dist/hygiene-audit-cli.mjs`;
  if (existsSync(distCandidate)) return distCandidate;
  const srcCandidate = `${root}/src/cli/hygiene-audit-cli.mjs`;
  if (existsSync(srcCandidate)) return srcCandidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'hygiene-audit-cli.mjs').replace(/\\/g, '/');
}

const joinShellTail = (arr) => (
  arr.length <= 1
    ? (arr[0] || '')
    : arr.map((t) => (t === '' || /[\s"'`]/.test(t) ? JSON.stringify(t) : t)).join(' ')
);

/**
 * 拆解 pwsh/powershell/cmd/bash 等外壳封装的内层命令（保留含空格参数边界）
 */
export function extractWrappedShellInnerCommand(program, rest) {
  const tokens = tokenizeShellArgs(rest);
  if (tokens.length === 0) return '';
  if (program === 'pwsh' || program === 'powershell') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '-command' || lower === '-c') {
        return joinShellTail(tokens.slice(i + 1)).trim();
      }
      if (lower.startsWith('-command:') || lower.startsWith('-c:')) {
        const first = tokens[i].slice(tokens[i].indexOf(':') + 1);
        const tail = first ? [first, ...tokens.slice(i + 1)] : tokens.slice(i + 1);
        return joinShellTail(tail).trim();
      }
    }
    return '';
  }
  if (program === 'cmd') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '/c' || lower === '/k') {
        return joinShellTail(tokens.slice(i + 1)).trim();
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

function extractCdTarget(program, rest) {
  if (!/^(?:cd|chdir|set-location|sl|pushd)$/.test(program)) return '';
  const tokens = tokenizeShellArgs(rest);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t) continue;
    if (/^\/d$/i.test(t)) continue;
    if (/^-(?:path|literalpath)$/i.test(t) && i + 1 < tokens.length) {
      return tokens[i + 1];
    }
    if (/^-(?:path|literalpath)[=:]/i.test(t)) {
      return t.replace(/^-(?:path|literalpath)[=:]/i, '');
    }
    if (t.startsWith('-') && t !== '-') continue;
    return t;
  }
  return '';
}

/**
 * 解析命令中全部真实执行的 `git commit` 目标仓库与是否包含未暂存改动（支持多层壳解包与多仓合并）
 * @param {string} commandText
 * @param {string} [baseDir]
 * @param {number} [depth]
 * @returns {Array<{ repoPath: string, includesUnstaged: boolean }>}
 */
export function inspectGitCommitTargets(commandText, baseDir = '', depth = 0) {
  const raw = String(commandText || '');
  if (!raw || depth > 3 || !/\bgit\b/i.test(raw) || !/\bcommit\b/i.test(raw)) {
    return [];
  }

  const resolveRepoKey = (repo) => (repo ? resolve(repo).toLowerCase() : '');
  const targets = [];
  let currentDir = baseDir;
  let prevDir = '';
  const dirStack = [];
  const priorGitAddKeys = new Set();
  const segments = splitShellSegments(raw);
  for (const seg of segments) {
    const stages = splitPipelineStages(seg);
    for (const stage of stages) {
      const { program, rest } = extractFirstProgram(stage);
      if (!program) continue;

      if (stages.length === 1 && program === 'popd') {
        if (dirStack.length > 0) {
          prevDir = currentDir;
          currentDir = dirStack.pop();
        }
        continue;
      }

      if (!rest) continue;

      if (stages.length === 1) {
        const cdDir = extractCdTarget(program, rest);
        if (cdDir) {
          if (program === 'pushd') {
            dirStack.push(currentDir || process.cwd());
            prevDir = currentDir;
            currentDir = isAbsolute(cdDir) ? resolve(cdDir) : resolve(currentDir || process.cwd(), cdDir);
          } else if (cdDir === '-') {
            if (prevDir) {
              const oldCur = currentDir;
              currentDir = prevDir;
              prevDir = oldCur;
            }
          } else {
            prevDir = currentDir || process.cwd();
            currentDir = isAbsolute(cdDir) ? resolve(cdDir) : resolve(currentDir || process.cwd(), cdDir);
          }
          continue;
        }
      }

      if (
        program === 'pwsh' ||
        program === 'powershell' ||
        program === 'cmd' ||
        program === 'bash' ||
        program === 'sh' ||
        program === 'zsh'
      ) {
        const inner = extractWrappedShellInnerCommand(program, rest);
        if (inner) {
          const subTargets = inspectGitCommitTargets(inner, currentDir, depth + 1);
          for (const sub of subTargets) {
            const effRepo = sub.repoPath || (currentDir && currentDir !== baseDir ? currentDir : '');
            const subKey = resolveRepoKey(effRepo || currentDir || baseDir);
            targets.push({
              repoPath: effRepo,
              includesUnstaged: Boolean(sub.includesUnstaged || priorGitAddKeys.has(subKey))
            });
          }
        }
        continue;
      }

      if (program !== 'git') continue;
      const tokens = tokenizeShellArgs(rest);
      let subCmd = '';
      let subIdx = -1;
      let effectiveRepo = '';
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i];
        if (!t) continue;
        if (t === '-C' && i + 1 < tokens.length) {
          const dirArg = tokens[i + 1];
          effectiveRepo = isAbsolute(dirArg)
            ? resolve(dirArg)
            : resolve(effectiveRepo || currentDir || process.cwd(), dirArg);
          i += 1;
          continue;
        }
        if (t.startsWith('-C') && t.length > 2) {
          const dirArg = t.slice(2);
          effectiveRepo = isAbsolute(dirArg)
            ? resolve(dirArg)
            : resolve(effectiveRepo || currentDir || process.cwd(), dirArg);
          continue;
        }
        if (GIT_VALUE_FLAGS.has(t)) {
          i += 1;
          continue;
        }
        if (t.startsWith('-')) continue;
        subCmd = t.toLowerCase();
        subIdx = i;
        break;
      }
      if (subCmd === 'add' || subCmd === 'stage') {
        priorGitAddKeys.add(resolveRepoKey(effectiveRepo || currentDir || baseDir));
        continue;
      }
      if (subCmd !== 'commit') continue;

      let isNonExecuting = false;
      let afterDoubleDash = false;
      let commitIncludesUnstaged = false;
      for (let j = subIdx + 1; j < tokens.length; j += 1) {
        const rawArg = tokens[j];
        if (!rawArg) continue;
        if (!afterDoubleDash && rawArg === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (afterDoubleDash) {
          commitIncludesUnstaged = true;
          continue;
        }
        const arg = rawArg.toLowerCase();
        if (GIT_COMMIT_VALUE_FLAGS.has(arg)) {
          j += 1;
          continue;
        }
        if (NON_COMMIT_FLAGS.has(arg)) {
          isNonExecuting = true;
          break;
        }
        if (arg === '--all' || arg === '--include' || arg === '--only') {
          commitIncludesUnstaged = true;
          continue;
        }
        if (rawArg.startsWith('-') && !rawArg.startsWith('--') && rawArg.length > 1) {
          for (let k = 1; k < rawArg.length; k += 1) {
            const ch = rawArg[k];
            if (ch === 'h') {
              isNonExecuting = true;
              break;
            }
            if (ch === 'a' || ch === 'i' || ch === 'o') {
              commitIncludesUnstaged = true;
            }
            if (ch === 'm' || ch === 'F' || ch === 't' || ch === 'c' || ch === 'C') {
              if (k === rawArg.length - 1) j += 1;
              break;
            }
          }
          if (isNonExecuting) break;
          continue;
        }
        if (!rawArg.startsWith('-')) {
          commitIncludesUnstaged = true;
        }
      }
      if (isNonExecuting) continue;

      let resolvedRepo = effectiveRepo;
      if (!resolvedRepo && currentDir && currentDir !== baseDir) {
        resolvedRepo = currentDir;
      }
      const commitKey = resolveRepoKey(resolvedRepo || currentDir || baseDir);
      targets.push({
        repoPath: resolvedRepo,
        includesUnstaged: priorGitAddKeys.has(commitKey) || commitIncludesUnstaged
      });
    }
  }

  return targets;
}

function getPayloadFallbackWorkspace(payload) {
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      const clean = String(p || '').trim();
      if (clean) return clean;
    }
  }
  const hint = resolveWorkspaceHintFromPayload(payload);
  if (hint) return hint;
  return String(payload?.cwd || '').trim();
}

/**
 * 解析 git -C <path> commit 中的目标仓库路径，回退 payload.workspacePaths / resolveWorkspaceHintFromPayload / payload.cwd
 * @param {string} commandText
 * @param {object} [payload]
 * @returns {string}
 */
export function extractGitCommitWorkspace(commandText, payload = {}) {
  const fallback = getPayloadFallbackWorkspace(payload);
  const baseDir = fallback ? resolve(fallback) : process.cwd();
  const targets = inspectGitCommitTargets(commandText, baseDir);
  if (targets[0]?.repoPath) return targets[0].repoPath;
  return fallback ? resolve(fallback) : '';
}

function buildBlockFingerprint(blockFindings) {
  const raw = blockFindings
    .map((f) => `${f.code}|${f.file}|${f.line}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * PreToolUse -> run_command(git commit) 提交前仓库卫生拦截门禁（全链路 Fail-Open）
 */
export function evaluateRepoHygieneCommitGate(payload, args, ctx, { getHierarchy } = {}) {
  try {
    const commandText = unwrapString(args?.CommandLine ?? args?.command ?? args?.cmd);
    if (!commandText) return null;

    const fallbackWs = getPayloadFallbackWorkspace(payload);
    const fallbackRoot = fallbackWs ? resolve(fallbackWs) : '';
    const targets = inspectGitCommitTargets(commandText, fallbackRoot || process.cwd());
    if (targets.length === 0) return null;

    const { settings, dataDir, now = Date.now() } = ctx || {};
    const qg = settings?.modules?.quotaGuard;
    const rh = qg?.repoHygiene;
    if (!settings?.enabled || !qg?.enabled || rh?.enabled === false || rh?.commitGateEnabled === false) {
      return null;
    }

    const lastUserInput = String(payload?.lastUserInput || '');
    if (hasEscapeHatch(lastUserInput, '#skip-hygiene')) return null;

    const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
    if (hierarchy?.self?.isChild) return null;
    if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

    const mergedTargets = new Map();
    for (const target of targets) {
      const targetRoot = target.repoPath || fallbackRoot;
      if (!targetRoot) continue;
      const resolvedRoot = resolve(targetRoot);
      const dedupKey = resolvedRoot.toLowerCase();
      const existing = mergedTargets.get(dedupKey);
      if (existing) {
        existing.includesUnstaged = existing.includesUnstaged || Boolean(target.includesUnstaged);
      } else {
        mergedTargets.set(dedupKey, {
          workspaceRoot: resolvedRoot,
          includesUnstaged: Boolean(target.includesUnstaged)
        });
      }
    }
    if (mergedTargets.size === 0) return null;

    const conversationId = String(payload?.conversationId || '').trim();
    const convScope = conversationId || 'anon';
    const maxIntercepts = clampInt(rh?.maxInterceptsPerBatch, 1, 5, 1);

    for (const { workspaceRoot, includesUnstaged } of mergedTargets.values()) {
      if (!existsSync(workspaceRoot)) continue;

      let files;
      let usedStaged;
      if (includesUnstaged) {
        const stagedRes = collectGitChangedFiles(workspaceRoot, { stagedOnly: true });
        const unstagedRes = collectGitChangedFiles(workspaceRoot, { stagedOnly: false });
        files = [...new Set([...stagedRes.files, ...unstagedRes.files])];
        usedStaged = false;
      } else {
        ({ files, usedStaged } = collectGitChangedFiles(workspaceRoot, { stagedOnly: true }));
        if (files.length === 0) {
          ({ files, usedStaged } = collectGitChangedFiles(workspaceRoot, { stagedOnly: false }));
        }
      }
      if (files.length === 0) continue;

      const report = auditWorkspaceHygiene(files, { workspaceRoot, settings });
      if (!report || report.blockCount === 0) continue;

      const blockFindings = report.findings.filter((f) => f.severity === HYGIENE_SEVERITIES.BLOCK);
      if (blockFindings.length === 0) continue;

      const wsHash = createHash('sha256')
        .update(resolve(workspaceRoot).replace(/\\/g, '/').toLowerCase())
        .digest('hex')
        .slice(0, 12);
      const fpHash = buildBlockFingerprint(blockFindings);
      const stateKey = `${convScope}::repoHygieneCommit::${wsHash}::${fpHash}`;

      const prev = getStateKey(stateKey, { dataDir, now });
      const prevCount = Number(prev?.count || 0);
      if (prevCount >= maxIntercepts) {
        continue;
      }

      const nextCount = prevCount + 1;
      markStateKey(stateKey, {
        count: nextCount,
        workspaceRoot,
        fpHash,
        blockCount: report.blockCount,
        usedStaged
      }, { dataDir, now });

      const blockText = formatHygieneFindings(report, { maxItems: 8, includeWarnings: false });
      const cliPath = resolveHygieneAuditCliPath();
      const wsCli = resolve(workspaceRoot).replace(/\\/g, '/');
      const cliModeFlag = usedStaged ? '--staged' : '--git-diff';
      const recheckCmd = `node "${cliPath}" --workspace "${wsCli}" ${cliModeFlag} --text`;

      const reasonLines = [
        `【天工仓库卫生门禁·提交前拦截】检测到 ${report.blockCount} 项高置信阻塞缺陷${report.warnCount > 0 ? `（另含 ${report.warnCount} 项警告）` : ''}，已拦截本次 git commit（第 ${nextCount}/${maxIntercepts} 次拦截）：`,
        blockText,
        `- 一键复测命令：${recheckCmd}`,
        '- 请修复上述阻塞项并重新暂存后再提交；如确认为误报需单次放行，请在用户消息中附带 #skip-hygiene。'
      ].filter(Boolean);

      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'repo_hygiene_before_commit',
        action: 'deny',
        conversationId,
        target: `${blockFindings.length} 项阻塞缺陷`,
        reason: `提交前仓库卫生拦截（第 ${nextCount}/${maxIntercepts} 次）：${blockFindings.slice(0, 3).map((f) => `${f.code}@${f.file}:${f.line}`).join('、')}`
      }, { dataDir });

      return {
        decision: 'deny',
        reason: redactCredentialText(reasonLines.join('\n'))
      };
    }

    return null;
  } catch {
    return null;
  }
}

function collectCandidateRootsFromPayload(payload) {
  const raw = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) raw.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) {
    raw.push(payload.workspaceRoot.trim());
  }
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    raw.push(payload.cwd.trim());
  }

  const roots = [];
  const seen = new Set();
  for (const item of raw) {
    try {
      const abs = resolve(item);
      const key = abs.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key) || !existsSync(abs)) continue;
      seen.add(key);
      roots.push(abs);
    } catch {
      // 忽略无效工作区路径
    }
  }
  return roots;
}

/**
 * 供 daily-review-guard 并轨调用的仓库卫生线索收集器（Fail-Open，无发现或关闭返回空串）
 * @param {string[]} files
 * @param {object} payload
 * @param {object} ctx
 * @returns {string}
 */
export function collectReviewHygieneSummary(files, payload, ctx) {
  try {
    const settings = ctx?.settings;
    const qg = settings?.modules?.quotaGuard;
    const rh = qg?.repoHygiene;
    if (!settings?.enabled || !qg?.enabled || rh?.enabled === false || rh?.reviewAttachEnabled === false) {
      return '';
    }

    const lastUserInput = String(payload?.lastUserInput || '');
    if (hasEscapeHatch(lastUserInput, '#skip-hygiene')) return '';
    if (!Array.isArray(files) || files.length === 0) return '';

    const roots = collectCandidateRootsFromPayload(payload);
    const defaultRoot = roots[0] || resolveWorkspaceHintFromPayload(payload) || '';
    const groups = new Map();

    const addToGroup = (rootKey, fileItem) => {
      if (!groups.has(rootKey)) groups.set(rootKey, []);
      groups.get(rootKey).push(fileItem);
    };

    for (const rawFile of files) {
      const clean = String(rawFile || '').trim();
      if (!clean || isScratchOrTempPath(clean)) continue;

      if (isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean)) {
        const absFile = resolve(clean);
        let matchedRoot = '';
        for (const r of roots) {
          const rel = relative(r, absFile).replace(/\\/g, '/');
          if (rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
            matchedRoot = r;
            break;
          }
        }
        if (!matchedRoot) {
          if (roots.length > 0) continue;
          addToGroup(defaultRoot || dirname(absFile), clean);
          continue;
        }
        addToGroup(matchedRoot, clean);
        continue;
      }

      let matchedRoot = '';
      for (const r of roots) {
        const candidate = resolve(r, clean);
        const rel = relative(r, candidate).replace(/\\/g, '/');
        if (rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel) && existsSync(candidate)) {
          matchedRoot = r;
          break;
        }
      }
      if (!matchedRoot) {
        if (roots.length > 0) continue;
        addToGroup(defaultRoot, clean);
        continue;
      }
      addToGroup(matchedRoot, clean);
    }

    const mergedFindings = [];
    for (const [root, groupFiles] of groups.entries()) {
      const report = auditWorkspaceHygiene(groupFiles, {
        workspaceRoot: root || undefined,
        settings
      });
      if (Array.isArray(report?.findings) && report.findings.length > 0) {
        mergedFindings.push(...report.findings);
      }
    }

    if (mergedFindings.length === 0) return '';

    mergedFindings.sort((a, b) => {
      const rankA = a.severity === HYGIENE_SEVERITIES.BLOCK ? 0 : 1;
      const rankB = b.severity === HYGIENE_SEVERITIES.BLOCK ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      const fileCmp = String(a.file || '').localeCompare(String(b.file || ''));
      if (fileCmp !== 0) return fileCmp;
      return (a.line || 0) - (b.line || 0);
    });

    return redactCredentialText(formatHygieneFindings({ findings: mergedFindings }, { maxItems: 6, includeWarnings: true })).trim();
  } catch {
    return '';
  }
}
