/**
 * Quota Guard - 提交前仓库卫生与防泄露拦截门禁（PreToolUse -> run_command）
 *
 * 职责与护栏：
 * 1. 极速短路：非 git commit 命令（<0.1ms）直接放行，零文件 IO；支持识别 pwsh/cmd/bash 外壳与 git -C <path> commit。
 * 2. 分级拦截：仅当本次提交候选内容（暂存版本及命令明确收录的工作区版本）命中 severity='block' 高置信硬伤时拦截提交；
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
import { isAutomationHookPayload } from '../../core/antigravity-db.mjs';
import { resolveWorkspaceHintFromPayload } from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import {
  HYGIENE_SEVERITIES,
  auditWorkspaceHygiene,
  collectGitCommitFiles,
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
  '-m', '--message', '-F', '--file', '-c', '-C', '--reedit-message', '-t', '--template',
  '--reuse-message', '--author', '--date', '--cleanup', '--fixup', '--squash',
  '--trailer'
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

// 只解析参数，不执行原命令。路径保留 Git 路径规格语义，交给目标仓库匹配。
function parseSelection(args, adding) {
  const paths = [];
  let all = false, update = false, include = false, force = false, pathFile = '', nul = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { paths.push(...args.slice(i + 1)); break; }
    if (arg === '--pathspec-from-file') { pathFile = args[++i] || '-'; continue; }
    if (arg.startsWith('--pathspec-from-file=')) { pathFile = arg.slice(arg.indexOf('=') + 1); continue; }
    if (arg === '--pathspec-file-nul') { nul = true; continue; }
    if (!adding && GIT_COMMIT_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (NON_COMMIT_FLAGS.has(arg) || (adding && ['--intent-to-add', '--refresh'].includes(arg))) return null;
    if (arg === '--all') all = true;
    if (adding && (arg === '--update' || arg === '--renormalize')) update = true;
    if (adding && arg === '--force') force = true;
    if (!adding && arg === '--include') include = true;
    if (arg.startsWith('--')) continue;
    if (!arg.startsWith('-')) { paths.push(arg); continue; }
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k];
      if (ch === 'h') return null;
      if (adding) {
        if (ch === 'n' || ch === 'N') return null;
        if (ch === 'A') all = true;
        if (ch === 'u') update = true;
        if (ch === 'f') force = true;
      } else {
        if (ch === 'a') all = true;
        if (ch === 'i') include = true;
        if ('mFtcCS'.includes(ch)) {
          if (ch !== 'S' && k === arg.length - 1) i++;
          break;
        }
      }
    }
  }
  if (adding && !paths.length && !pathFile && !all && !update) return null;
  return { paths, pathFile, nul, all, update, include, force };
}

/** 每次提交保留当时之前的 add，外壳之间共享暂存意图，工作目录仍各自隔离。 */
export function inspectGitCommitTargets(commandText, baseDir = '', depth = 0, adds = []) {
  const raw = String(commandText || '');
  if (!raw || depth > 3 || !/\bgit\b/i.test(raw) || (!depth && !/\bcommit\b/i.test(raw))) return [];

  const targets = [];
  let currentDir = baseDir;
  let prevDir = '';
  const dirStack = [];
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
          targets.push(...inspectGitCommitTargets(inner, currentDir, depth + 1, adds));
        }
        continue;
      }

      if (program !== 'git') continue;
      const tokens = tokenizeShellArgs(rest);
      let subCmd = '';
      let subIdx = -1;
      let effectiveRepo = '';
      const pathFlags = [];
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
        if (/^--(?:literal|glob|noglob|icase)-pathspecs$/.test(t)) pathFlags.push(t);
        if (GIT_VALUE_FLAGS.has(t)) {
          i += 1;
          continue;
        }
        if (t.startsWith('-')) continue;
        subCmd = t.toLowerCase();
        subIdx = i;
        break;
      }
      const adding = subCmd === 'add' || subCmd === 'stage';
      if (!adding && subCmd !== 'commit') continue;
      const selection = parseSelection(tokens.slice(subIdx + 1), adding);
      if (!selection) continue;
      const repoPath = effectiveRepo || currentDir;
      const intent = { repoPath, pathFlags, ...selection };
      if (adding) adds.push(intent);
      else targets.push({ ...intent, adds: adds.slice() });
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
    const cwd = unwrapString(args?.Cwd ?? args?.cwd);
    const targets = inspectGitCommitTargets(commandText, resolve(fallbackWs || process.cwd(), cwd || '.'));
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

    const conversationId = String(payload?.conversationId || '').trim();
    const convScope = conversationId || 'anon';
    const maxIntercepts = clampInt(rh?.maxInterceptsPerBatch, 1, 5, 1);

    const roots = new Map();
    const seen = new Set();
    for (const target of targets) {
      if (!target.repoPath || !existsSync(target.repoPath)) continue;
      // 同仓不同次提交可能选择不同路径，不能把暂存版与工作区版合并为一次全仓扫描。
      const signature = JSON.stringify(target);
      if (seen.has(signature)) continue;
      seen.add(signature);
      const { workspaceRoot, files, stagedBlobs, usedStaged } = collectGitCommitFiles(target, roots);
      if (!files.length) continue;
      const report = auditWorkspaceHygiene(files, { workspaceRoot, settings, stagedBlobs });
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
        `- ${usedStaged ? '暂存区复测' : '工作区全量排查（范围可能大于本次提交）'}：${recheckCmd}`,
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
