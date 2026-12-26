// 只从宿主的根/成员关系和配对回执生成事实，不接收 CLI 提交的成员名单、测试结论或源码。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve, join, isAbsolute, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityRoot,
  isSwarmSystemRoleName,
  readConversationFamilySummaries,
  READ_ONLY_OR_SANDBOX_SUBAGENTS
} from './antigravity-db.mjs';
import {
  batchCheckSpecs,
  classifyToolResult,
  commandExitCode,
  extractBackgroundTaskId,
  isTimerNotificationBody,
  parseBatchCheckReceipts,
  pendingToolBatch,
  rawResultBody,
  resultHeader,
  toolCallKey
} from './tool-result.mjs';
import { acceptanceReceiptFields, evaluateAcceptanceRequirements, onlyInspection } from './blueprint-acceptance.mjs';
import {
  collectBlueprintGraph,
  collectPostLandSuccessorScopes,
  computeDownstreamInvalidation,
  evaluateCondition,
  getBlueprintReviewScope,
  hasAcceptedSlice,
  hasLandedPhase,
  isFinalReviewPhase,
  sliceRequiresReview
} from './blueprint-graph.mjs';
import { isSafeConversationId, unwrapJsonString } from './insights-contract.mjs';
import { checkDatabasePaths, requirePlainPath } from './secret-scan.mjs';
import { getStateKey, markStateKey, updateStateKey } from './state.mjs';
import { loadSettings } from './settings.mjs';
import { cleanId } from './gateway-catalog.mjs';
import { gatewayForRoles, gatewayTiers } from './gateway-models.mjs';
import { captureBlueprintSnapshot, captureReviewDiffAnchors, captureScopedBlueprintSnapshot } from './blueprint-snapshot.mjs';
import {
  analyzeShardCoupling,
  buildAcceptedReviewRecord,
  buildInReviewLedgerPlan,
  compareReview,
  computeReviewContext,
  describeReview,
  displayName,
  isHighFanoutSharedFile,
  planReviewShards,
  reviewCandidate,
  sliceNeedsFinal
} from './engineering-review.mjs';
import { parseReviewVerdict } from './repair-convergence.mjs';
import { reviewReadbacks, trackReviewRead, verificationReceipts } from './blueprint-review-reads.mjs';
import {
  absPathKey,
  extractBatchSearchDiffEvidence,
  extractBatchSearchHeadShowEvidence,
  extractBatchSearchSpillInfo,
  extractReadFileDeliveredSpillChunk,
  inspectExternalFileTarget,
  inspectWorkspaceDiffTargets,
  mergeLineRanges,
  parsePartialReadDeliveredRange,
  parseUnifiedDiffHunks,
  reconstructSpillReadText,
  resolveGitRepoRoot,
  resolvePartialReadCoverage,
  validateCommittedHeadShowCommand,
  validateWorkingTreeGitDiffCommand,
  verifyFileReviewCoverage
} from './daily-review-evidence.mjs';
import { combineVerificationStamps, qualifies, receiptKey, verificationRuleStamp } from './verification-policy.mjs';
import { hostTaskResult, testOutcome, taskProgress, summarizeRuns, taskBody } from './verification-tasks.mjs';
import { scratchTargets, trackScratch } from './blueprint-scratch.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { REPO_PROCESS_FILE_REL_PATHS } from './repo-tiangong.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const missing = message => ({ ok: false, code: 'EVIDENCE_INCOMPLETE', message });
const PROCESS_FILES = new Set(REPO_PROCESS_FILE_REL_PATHS.flatMap(name => [name, name + '.lock']));
const normPathKey = p => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
const local = (root, file) => {
  if (typeof file !== 'string' || !file) return '';
  const path = file.startsWith('file:') ? fileURLToPath(file) : file;
  const rel = relative(root, resolve(root, path)).replaceAll('\\', '/');
  return isAbsolute(rel) || rel.startsWith('../') || rel === '..' ? '' : rel;
};
const isWorkspaceBusinessPath = (rel) => Boolean(rel && !PROCESS_FILES.has(rel) && !rel.startsWith('.tiangong/'));

function formatOutOfWorkspaceTarget(rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '(未知路径)';
  try {
    const target = raw.startsWith('file:') ? fileURLToPath(raw) : raw;
    const abs = resolve(target);
    const tmpRoot = resolve(tmpdir());
    const relTmp = relative(tmpRoot, abs).replaceAll('\\', '/');
    if (relTmp && !isAbsolute(relTmp) && !relTmp.startsWith('../') && relTmp !== '..') {
      return `<Temp>/${redactCredentialText(relTmp).slice(0, 80)}`;
    }
    const name = basename(abs) || 'unknown';
    return `<仓外>/${redactCredentialText(name).slice(0, 80)}`;
  } catch {
    return '<仓外>/(无效路径)';
  }
}

function atOrAfterFrozen(r, frozenAt, { missingAsAfter = true } = {}) {
  if (!frozenAt) return true;
  if (!Number.isFinite(r?.at) || r.at <= 0) return missingAsAfter;
  const bound = r.atTruncatedToSecond ? r.at + 999 : r.at;
  return bound >= frozenAt;
}

function describeOutOfScopeWrites(receipts, scopes, match) {
  const targets = [];
  const seen = new Set();
  for (const r of receipts) {
    if (r.path && match(r.path, scopes)) continue;
    const label = r.path ? displayName(r.path) : (r.outOfWorkspaceTarget || '(仓外路径)');
    if (!seen.has(label)) {
      seen.add(label);
      targets.push(label);
    }
  }
  return targets;
}

function unwrapJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  const unwrapped = unwrapJsonString(raw);
  if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) return unwrapped;
  try {
    const parsed = JSON.parse(String(unwrapped || raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const BATCH_CHECK_TOOLS = new Set(['mcp_agy-fast_fast_run_checks', 'fast_run_checks', 'mcp__agy-fast__fast_run_checks']);
const BATCH_EDIT_TOOLS = new Set(['mcp_agy-fast_fast_apply_edits', 'fast_apply_edits', 'mcp__agy-fast__fast_apply_edits']);
const BATCH_SEARCH_TOOLS = new Set(['mcp_agy-fast_fast_batch_search', 'fast_batch_search', 'mcp__agy-fast__fast_batch_search']);
const ALL_WRITE_TOOLS = new Set([
  'edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content',
  'write_to_file', 'patch_file', 'apply_patch', ...BATCH_EDIT_TOOLS
]);

function extractWriteEntriesFromArgs(name, rawArgs, root) {
  const lower = String(name || '').trim().toLowerCase();
  const args = unwrapJsonObject(rawArgs);
  const out = [];
  if (BATCH_EDIT_TOOLS.has(lower)) {
    const cwd = String(unwrapJsonString(args?.cwd || '')).trim();
    let edits = args?.edits;
    if (typeof edits === 'string') {
      try {
        edits = JSON.parse(String(unwrapJsonString(edits) || edits));
      } catch {
        edits = [];
      }
    }
    if (!Array.isArray(edits)) edits = [];
    for (const item of edits) {
      const raw = String(unwrapJsonString(item?.path ?? item?.Path ?? item?.filePath ?? item?.AbsolutePath ?? '')).trim();
      if (!raw) continue;
      const full = cwd && !isAbsolute(raw) ? join(cwd, raw) : raw;
      const rel = local(root, full);
      out.push({ path: rel, outOfWorkspaceTarget: rel ? '' : formatOutOfWorkspaceTarget(full) });
    }
    return out;
  }
  const raw = unwrapJsonString(args?.Path ?? args?.TargetFile ?? args?.path ?? args?.filePath ?? args?.AbsolutePath ?? '');
  if (!raw) return out;
  const rel = local(root, raw);
  out.push({ path: rel, outOfWorkspaceTarget: rel ? '' : formatOutOfWorkspaceTarget(raw) });
  return out;
}

// 只识别完整的字面路径语法，绝不执行、展开变量、通配符或从混合脚本中摘取成功片段。
function literalArgs(text, { allowDiffChars = false } = {}) {
  const args = [];
  const token = allowDiffChars
    ? /[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\p{L}\p{N}._:@=/\\-]+))(?=[ \t]|$)/uy
    : /[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\p{L}\p{N}._:/\\-]+))(?=[ \t]|$)/uy;
  const allowRe = allowDiffChars
    ? /^[\p{L}\p{N}._ :@=/\\-]+$/u
    : /^[\p{L}\p{N}._ :/\\-]+$/u;
  while (token.lastIndex < text.length) {
    const m = token.exec(text);
    if (!m || args.length >= 128) return null;
    const arg = m[1] ?? m[2] ?? m[3];
    if (!allowRe.test(arg) || arg.trim() !== arg) return null;
    args.push(arg);
  }
  return args;
}

const SAFE_ERROR_ACTION_VALUES = new Set(['silentlycontinue', 'ignore', 'continue', 'stop']);
const READONLY_FS_CHECK_CMDS = new Set(['get-childitem', 'gci', 'test-path', 'ls', 'dir']);
const READONLY_FS_BOOL_FLAGS = new Set(['-force', '-name', '-file', '-directory', '-l', '-a', '-la', '-al', '-1']);
const TEST_PATH_TYPES = new Set(['any', 'leaf', 'container']);

function isWorkspaceSafePath(value, base, root, { allowRoot = false } = {}) {
  if (!value || value.startsWith('-') || /(?:^|[\\/])(?:\.\.|\.git)(?:[\\/]|$)|:(?![\\/])/i.test(value)) return null;
  const abs = resolve(base, value);
  if (relative(root, abs) === '') return allowRoot ? '' : null;
  const rel = local(root, abs);
  return rel ? rel : null;
}

function isReadOnlyFsCheckSegment(exe, args, base, root) {
  if (!READONLY_FS_CHECK_CMDS.has(exe)) return false;
  let pathCount = 0;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    const lower = token.toLowerCase();
    if (lower === '-literalpath' || lower === '-path') {
      const val = args[++i];
      if (isWorkspaceSafePath(val, base, root, { allowRoot: true }) === null) return false;
      pathCount += 1;
      continue;
    }
    if (lower === '-erroraction' || lower === '-ea') {
      const val = String(args[++i] || '').toLowerCase();
      if (!SAFE_ERROR_ACTION_VALUES.has(val)) return false;
      continue;
    }
    if (exe === 'test-path' && lower === '-pathtype') {
      const val = String(args[++i] || '').toLowerCase();
      if (!TEST_PATH_TYPES.has(val)) return false;
      continue;
    }
    if (exe !== 'test-path' && READONLY_FS_BOOL_FLAGS.has(lower)) {
      continue;
    }
    if (token.startsWith('-')) return false;
    if (isWorkspaceSafePath(token, base, root, { allowRoot: true }) === null) return false;
    pathCount += 1;
  }
  return exe === 'test-path' ? pathCount >= 1 : true;
}

function parseFileMutationSegment(exe, args, base, root) {
  if (exe === 'git') {
    let gitBase = base;
    let i = 0;
    if (args[i] === '-C') {
      const dir = args[i + 1];
      if (isWorkspaceSafePath(dir, base, root, { allowRoot: true }) === null) return null;
      gitBase = resolve(base, dir);
      i += 2;
    }
    const op = args[i++];
    if (op !== 'rm' && op !== 'mv') return null;
    while (i < args.length && (args[i] === '-f' || args[i] === '--force')) i += 1;
    if (args[i] === '--') i += 1;
    const rest = args.slice(i);
    if (!rest.length || rest.some(a => a.startsWith('-'))) return null;
    if (op === 'mv') {
      if (rest.length !== 2) return null;
      const from = isWorkspaceSafePath(rest[0], gitBase, root);
      const to = isWorkspaceSafePath(rest[1], gitBase, root);
      if (!from || !to || normPathKey(from) === normPathKey(to)) return null;
      return [{ from, to }];
    }
    const ops = [];
    for (const raw of rest) {
      const from = isWorkspaceSafePath(raw, gitBase, root);
      if (!from) return null;
      ops.push({ from, to: '' });
    }
    return ops;
  }
  if (exe === 'remove-item' || exe === 'ri' || exe === 'del' || exe === 'rm') {
    const targets = [];
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      const lower = token.toLowerCase();
      if (lower === '-literalpath' || lower === '-path') {
        const val = args[++i];
        const rel = isWorkspaceSafePath(val, base, root);
        if (!rel) return null;
        targets.push(rel);
        continue;
      }
      if (lower === '-force' || lower === '-f') continue;
      if (lower === '-erroraction' || lower === '-ea') {
        const val = String(args[++i] || '').toLowerCase();
        if (!SAFE_ERROR_ACTION_VALUES.has(val)) return null;
        continue;
      }
      if (token === '--') {
        for (let j = i + 1; j < args.length; j += 1) {
          const rel = isWorkspaceSafePath(args[j], base, root);
          if (!rel) return null;
          targets.push(rel);
        }
        break;
      }
      if (token.startsWith('-')) return null;
      const rel = isWorkspaceSafePath(token, base, root);
      if (!rel) return null;
      targets.push(rel);
    }
    if (!targets.length) return null;
    return targets.map(from => ({ from, to: '' }));
  }
  if (exe === 'move-item' || exe === 'mi' || exe === 'mv') {
    let fromRaw = '';
    let toRaw = '';
    const positional = [];
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      const lower = token.toLowerCase();
      if (lower === '-literalpath' || lower === '-path') {
        if (fromRaw || i + 1 >= args.length) return null;
        fromRaw = args[++i];
        continue;
      }
      if (lower === '-destination') {
        if (toRaw || i + 1 >= args.length) return null;
        toRaw = args[++i];
        continue;
      }
      if (lower === '-force' || lower === '-f') continue;
      if (lower === '-erroraction' || lower === '-ea') {
        const val = String(args[++i] || '').toLowerCase();
        if (!SAFE_ERROR_ACTION_VALUES.has(val)) return null;
        continue;
      }
      if (token === '--') {
        for (let j = i + 1; j < args.length; j += 1) positional.push(args[j]);
        break;
      }
      if (token.startsWith('-')) return null;
      positional.push(token);
    }
    if (!fromRaw && positional.length) fromRaw = positional.shift();
    if (!toRaw && positional.length) toRaw = positional.shift();
    if (positional.length || !fromRaw || !toRaw) return null;
    const from = isWorkspaceSafePath(fromRaw, base, root);
    const to = isWorkspaceSafePath(toRaw, base, root);
    if (!from || !to || normPathKey(from) === normPathKey(to)) return null;
    return [{ from, to }];
  }
  return null;
}

function fileOperations(command, cwd, root) {
  if (!root || typeof command !== 'string' || !command.trim() || command.length > 65536) return [];
  if (!/\b(?:Remove-Item|Move-Item|ri|mi|del|rm|mv)\s/i.test(command)) return [];
  const base = resolve(root, cwd || '.');
  if (relative(root, base) && !local(root, base)) return [];
  const trimmed = command.trim().replace(/;\s*$/, '');
  const segments = trimmed.split(/(?:[ \t]*;[ \t]*(?:\r?\n[ \t]*)?|[ \t]*&&[ \t]*(?:\r?\n[ \t]*)?|[ \t]*\r?\n[ \t]*)/);
  const operations = [];
  for (const segment of segments) {
    const args = literalArgs(segment.trim());
    if (!args?.length) return [];
    const exe = args.shift().toLowerCase();
    const mutated = parseFileMutationSegment(exe, args, base, root);
    if (mutated) {
      operations.push(...mutated);
      continue;
    }
    if (isReadOnlyFsCheckSegment(exe, args, base, root)) continue;
    return [];
  }
  return operations;
}

// 仅用于单条干净的包管理器依赖变更命令，禁止任何 shell 元字符、管道、重定向、通配符、波浪号展开或 PowerShell splatting。
function lockfileArgs(text) {
  const args = [];
  const token = /[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\p{L}\p{N}._:/\\=@^~+-]+))(?=[ \t]|$)/uy;
  while (token.lastIndex < text.length) {
    const m = token.exec(text);
    if (!m || args.length >= 64) return null;
    const unquoted = m[3] !== undefined;
    const arg = m[1] ?? m[2] ?? m[3];
    if (!/^[\p{L}\p{N}._ :/\\=@^~+-]+$/u.test(arg) || arg.trim() !== arg) return null;
    if (unquoted && (arg.startsWith('~') || /^@[\p{L}_][\p{L}\p{N}_]*$/u.test(arg))) return null;
    args.push(arg);
  }
  return args;
}

const PACKAGE_MANAGER_LOCKFILES = {
  pnpm: {
    subcommands: new Set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'dedupe', 'prune']),
    allowBare: false,
    dirFlags: new Set(['--dir', '-C']),
    valueFlags: new Set([
      '--dir', '-C', '--filter', '-F', '--loglevel', '--reporter', '--store-dir', '--registry',
      '--workspace-concurrency', '--network-concurrency', '--fetch-retries', '--resolution-mode', '--node-linker'
    ]),
    disallowedFlags: new Set(['--global', '-g', '--lockfile-dir', '--no-lockfile', '--dry-run', '--help', '-h', '--version', '-v', '--config', '--userconfig']),
    frozenFlags: new Set(['--frozen-lockfile']),
    unfrozenFlags: new Set(['--no-frozen-lockfile']),
    falseDisablesLockfile: new Set(['--lockfile']),
    lockfiles: ['pnpm-lock.yaml']
  },
  npm: {
    subcommands: new Set(['install', 'i', 'add', 'update', 'up', 'uninstall', 'remove', 'rm', 'un', 'dedupe', 'prune']),
    allowBare: false,
    dirFlags: new Set(['--prefix']),
    valueFlags: new Set(['--prefix', '--loglevel', '--registry', '--cache', '--workspace', '-w', '--omit', '--include', '--tag', '--save-prefix']),
    disallowedFlags: new Set(['--global', '-g', '--dry-run', '--no-package-lock', '--help', '-h', '--version', '-v', '--userconfig']),
    frozenFlags: new Set([]),
    unfrozenFlags: new Set([]),
    falseDisablesLockfile: new Set(['--package-lock']),
    lockfiles: ['package-lock.json', 'npm-shrinkwrap.json']
  },
  yarn: {
    subcommands: new Set(['install', 'add', 'remove', 'up', 'upgrade', 'dedupe']),
    allowBare: true,
    bareSafeFlags: new Set([
      '--cwd', '--offline', '--prefer-offline', '--ignore-scripts', '--silent', '--non-interactive',
      '--production', '--prod', '--registry', '--cache-folder', '--modules-folder',
      '--network-concurrency', '--network-timeout', '--no-frozen-lockfile', '--no-immutable'
    ]),
    dirFlags: new Set(['--cwd']),
    valueFlags: new Set(['--cwd', '--registry', '--cache-folder', '--modules-folder', '--network-concurrency', '--network-timeout']),
    disallowedFlags: new Set(['--global', '-g', '--no-lockfile', '--pure-lockfile', '--dry-run', '--help', '-h', '--version', '-v', '--use-yarnrc']),
    frozenFlags: new Set(['--frozen-lockfile', '--immutable']),
    unfrozenFlags: new Set(['--no-frozen-lockfile', '--no-immutable']),
    falseDisablesLockfile: new Set([]),
    lockfiles: ['yarn.lock']
  },
  bun: {
    subcommands: new Set(['install', 'i', 'add', 'a', 'remove', 'rm', 'update']),
    allowBare: false,
    dirFlags: new Set(['--cwd']),
    valueFlags: new Set(['--cwd', '--registry', '--backend', '--filter']),
    disallowedFlags: new Set(['--global', '-g', '--dry-run', '--help', '-h', '--version', '-v', '--config', '-c']),
    frozenFlags: new Set(['--frozen-lockfile']),
    unfrozenFlags: new Set(['--no-frozen-lockfile']),
    falseDisablesLockfile: new Set([]),
    lockfiles: ['bun.lock', 'bun.lockb']
  }
};

function lockfileOperations(command, cwd, root) {
  if (!root || typeof command !== 'string' || !command.trim() || command.length > 65536) return [];
  const trimmed = command.trim();
  if (!/^(?:pnpm|npm|yarn|bun)(?:\.(?:cmd|exe))?(?:\s|$)/i.test(trimmed)) return [];
  const args = lockfileArgs(trimmed);
  if (!args?.length) return [];
  const exe = args.shift().toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
  const spec = PACKAGE_MANAGER_LOCKFILES[exe];
  if (!spec) return [];
  const base = resolve(root, cwd || '.');
  if (relative(root, base) && !local(root, base)) return [];

  let dirArg = null;
  let subcommand = '';
  let frozen = false;
  const seenFlags = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token.startsWith('-')) {
      const eqIdx = token.indexOf('=');
      const rawFlag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;
      const flag = rawFlag.startsWith('--') ? rawFlag.toLowerCase() : rawFlag;
      seenFlags.push(flag);
      if (spec.disallowedFlags.has(flag) || (exe === 'pnpm' && flag.startsWith('--config.'))) return [];
      if (spec.falseDisablesLockfile.has(flag)) {
        if (inlineVal !== null) {
          if (/^(?:false|0)$/i.test(inlineVal)) return [];
        } else if (i + 1 < args.length && /^(?:true|false|1|0)$/i.test(args[i + 1])) {
          const nextVal = args[++i];
          if (/^(?:false|0)$/i.test(nextVal)) return [];
        }
        continue;
      }
      if (spec.frozenFlags.has(flag)) {
        frozen = inlineVal === null ? true : !/^(?:false|0)$/i.test(inlineVal);
        continue;
      }
      if (spec.unfrozenFlags.has(flag)) {
        frozen = inlineVal === null ? false : /^(?:false|0)$/i.test(inlineVal);
        continue;
      }
      if (spec.dirFlags.has(flag)) {
        if (dirArg !== null) return [];
        const val = inlineVal !== null ? inlineVal : args[++i];
        if (!val) return [];
        dirArg = val;
        continue;
      }
      if (inlineVal === null && spec.valueFlags.has(flag)) {
        i += 1;
        if (i >= args.length) return [];
      }
      continue;
    }
    if (!subcommand) {
      const lower = token.toLowerCase();
      if (!spec.subcommands.has(lower)) return [];
      subcommand = lower;
    }
  }
  if (!subcommand) {
    if (!spec.allowBare) return [];
    if (spec.bareSafeFlags && seenFlags.some(f => !spec.bareSafeFlags.has(f))) return [];
  }
  if (frozen) return [];
  let targetDir = base;
  if (dirArg !== null) {
    if (isWorkspaceSafePath(dirArg, base, root, { allowRoot: true }) === null) return [];
    targetDir = resolve(base, dirArg);
  }
  return spec.lockfiles
    .map(name => local(root, join(targetDir, name)))
    .filter(Boolean)
    .map(from => ({ from, to: '', kind: 'lockfile' }));
}

function hasFileOpCommandError(body) {
  for (const line of String(body || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    // 仅跳过 PowerShell Get-ChildItem 固定模式日期列与 POSIX ls -l 权限位列，避免目录内 error.ts / access-denied.vue 文件名误杀合法删除，同时防止普通英文报错被伪装跳过。
    const isPsListingRow = /^[-d][arhsl-]{4,5}\s+(?:\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4})\s+/i.test(trimmed);
    const isPosixListingRow = /^[-dlcbps][rwxstST-]{9}[.+@]?\s+\d+\s+/.test(trimmed);
    const isListingRow = (isPsListingRow || isPosixListingRow) &&
      !/(?:Remove-Item|Move-Item|CategoryInfo|FullyQualifiedErrorId|Access is denied|Permission denied|fatal:|error:)/i.test(trimmed);
    if (isListingRow) continue;
    if (/\b(?:error|failed|denied)\b|错误/i.test(line)) return true;
  }
  return false;
}

function extractCommandOperations(cmd, cwd, root, { passed, explicitExit, entry, body }) {
  if (!cmd || !root || !passed || explicitExit !== 0 || entry?.truncated_fields?.length || entry?.is_error || entry?.isError) {
    return [];
  }
  const ops = [];
  if (!hasFileOpCommandError(body)) {
    ops.push(...fileOperations(cmd, cwd, root));
  }
  ops.push(...lockfileOperations(cmd, cwd, root));
  return ops;
}

// 命令退出 0 不是文件已删除的证明。绑定本次 Git 变更和稳定快照，移动两端必须同时成立；锁文件仅在实际变动且未删除时生效。
function withFileOperations(members, snapshot, targets) {
  const deleted = new Set((snapshot.deletedFiles || []).map(normPathKey));
  const changed = new Set(targets.map(normPathKey));
  const allChanged = new Set([
    ...(snapshot.files || []),
    ...(snapshot.unrelatedChangedFiles || []),
    ...targets
  ].map(normPathKey));
  return members.map(m => {
    const writes = [], carriers = new Set();
    for (const r of m.receipts) {
      if (r.passed && !r.path && r.name === 'write_file') {
        const targets = scratchTargets(m.receipts, r);
        if (targets && targets.every(path => changed.has(normPathKey(path)))) {
          carriers.add(r);
          for (const path of targets) writes.push({ ...r, path, fileOperation: true, confirmed: false });
        }
      }
      if (r.name !== 'run_command' || !r.passed || !r.operations || !atOrAfterFrozen(r, snapshot.frozenAt, { missingAsAfter: false })) continue;
      for (const { from, to, kind } of r.operations) {
        if (kind === 'lockfile') {
          const key = normPathKey(from);
          if (!allChanged.has(key) || deleted.has(key)) continue;
          writes.push({
            name: 'run_command',
            fileOperation: true,
            at: r.at,
            completedAt: r.completedAt,
            path: from,
            passed: true,
            confirmed: changed.has(key) && !deleted.has(key)
          });
          continue;
        }
        const confirmed = changed.has(normPathKey(from)) && deleted.has(normPathKey(from)) &&
          (!to || (changed.has(normPathKey(to)) && !deleted.has(normPathKey(to))));
        // 两端均参与越界判定，无法印证的操作不能给文件背书。
        for (const path of to ? [from, to] : [from]) writes.push({ name: 'run_command', fileOperation: true,
          at: r.at, completedAt: r.completedAt, path, passed: true, confirmed });
      }
    }
    return writes.length || carriers.size ? { ...m, receipts: [...m.receipts.filter(r => !carriers.has(r)), ...writes] } : m;
  });
}

function isWriteReceipt(r) {
  return r.passed && (r.fileOperation || isWriteToolName(r.name));
}

function provesFile(r, key, snapshot) {
  return isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt, { missingAsAfter: false }) &&
    normPathKey(r.path) === key && (r.fileOperation ? r.confirmed : !snapshot.deletedFiles?.some(f => normPathKey(f) === key));
}

// 审查只能查本仓库的完整差异，禁止外部驱动、转换器、重定向、命令链和任意选项。截断时须另核落盘原件。
function reviewDiff(command, cwd, root) {
  const args = literalArgs(command);
  if (!root || !args || args.shift() !== 'git' || (cwd && relative(root, resolve(root, cwd)))) return false;
  if (args[0] === '-C') {
    args.shift();
    const dir = args.shift();
    if (!dir || relative(root, resolve(root, dir))) return false;
  }
  if (args.shift() !== 'diff') return false;
  const flags = new Set();
  while (['--no-ext-diff','--no-textconv','--no-renames'].includes(args[0])) flags.add(args.shift());
  if (flags.size !== 3) return false;
  const fromHead = args[0] === 'HEAD';
  if (fromHead) args.shift();
  if (args.shift() !== '--' || !args.length || !args.every(path => !path.startsWith('-') &&
      !path.includes(':') && !isAbsolute(path) && local(root, path) === path)) return false;
  return { paths: args, fromHead };
}

const SAFE_REVIEW_DIFF_BOOL_FLAGS = new Set([
  '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
  '--minimal', '--patience', '--histogram', '--patch', '-p',
  '--stat', '--numstat', '--shortstat', '--name-only', '--name-status',
  '--ignore-cr-at-eol', '-w', '--ignore-all-space', '-b', '--ignore-space-change'
]);

// 严格白名单校验只读工作树 git diff（必须携带 --no-ext-diff 与 --no-textconv 禁用外部驱动，且必须显式列出本仓路径；
// 仅用于豁免对本切片现存修改文件查 diff 的非只读工具误判，绝不替代 read_file 全文读回，亦绝不豁免删除文件或切片外路径）。
function isSafeReadOnlyGitDiff(command, cwd, root) {
  const args = literalArgs(command, { allowDiffChars: true });
  if (!root || !args || args.shift() !== 'git' || (cwd && relative(root, resolve(root, cwd)))) return null;
  if (args[0] === '-C') {
    args.shift();
    const dir = args.shift();
    if (!dir || relative(root, resolve(root, dir))) return null;
  }
  if (args.shift() !== 'diff') return null;
  let sawDashDash = false;
  let sawNoExtDiff = false;
  let sawNoTextconv = false;
  let refCount = 0;
  const paths = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!sawDashDash && tok === '--') {
      sawDashDash = true;
      continue;
    }
    if (!sawDashDash && tok.startsWith('-')) {
      if (tok === '--no-ext-diff') { sawNoExtDiff = true; continue; }
      if (tok === '--no-textconv') { sawNoTextconv = true; continue; }
      if (SAFE_REVIEW_DIFF_BOOL_FLAGS.has(tok)) continue;
      if (tok === '-U' || tok === '--unified') {
        const next = args[i + 1];
        if (!next || !/^\d+$/.test(next)) return null;
        i += 1;
        continue;
      }
      if (/^(?:-U\d+|--unified=\d+)$/.test(tok)) continue;
      return null;
    }
    if (!sawDashDash) {
      if (refCount === 0 && (tok === 'HEAD' || /^[a-f0-9]{7,64}$/i.test(tok))) {
        refCount += 1;
        continue;
      }
    }
    if (tok.startsWith('-') || tok.includes(':') || tok.includes('=') || isAbsolute(tok)) return null;
    const rel = local(root, tok);
    if (!rel) return null;
    paths.push(rel);
  }
  if (!sawNoExtDiff || !sawNoTextconv || !paths.length) return null;
  return { paths };
}

function isExemptExistingTargetDiffReceipt(r, targets, deleted) {
  if (!targets || !deleted || !Array.isArray(r?.safeReadOnlyDiffPaths) || !r.safeReadOnlyDiffPaths.length) return false;
  return r.safeReadOnlyDiffPaths.every(p => {
    const key = normPathKey(p);
    return targets.has(key) && !deleted.has(key);
  });
}

function isAllowedReadOnlyReviewTool(toolName, member) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (!lower) return false;
  if (readOnly.has(lower)) return true;
  if (lower.startsWith('mcp_')) {
    return READ_ONLY_DIRECT_MCP_TOOL_RE.test(lower.replace(/__/g, '_'));
  }
  if (lower === 'call_mcp_tool') {
    // readMember 已通过 hasMutatingReviewToolCall 逐条核验全部 call_mcp_tool 的内部 ToolName 均在 READ_ONLY_MCP_TOOL_RE 白名单内
    return member?.hasMutatingActivity === false;
  }
  return false;
}

function unverifiedReviewTools(member, verified, targets = null, deleted = null) {
  const tools = (member.tools || []).filter(t => !isAllowedReadOnlyReviewTool(t, member));
  return [...new Set(tools)].filter(t => {
    if (!['run_command','manage_task'].includes(t)) return true;
    const receipts = member.receipts.filter(r => r.name === t && !r.fileOperation);
    return receipts.length !== tools.filter(tool => tool === t).length ||
      receipts.some(r => !r.reviewRead && !verified.has(r) && !isExemptExistingTargetDiffReceipt(r, targets, deleted));
  });
}

// 统计可以接受不带身份的成功回执；恢复与验收必须能核到原始会话号。
export function swarmCreation(entry, name) {
  if (entry?.type !== 'GENERIC' || entry.status !== 'DONE' || entry.truncated_fields?.length ||
      classifyToolResult(entry) !== 'completed') return null;
  const header = resultHeader(entry.content);
  if (header.truncated) return null;
  const data = entry.structuredContent ?? entry.structured_content;
  if (data?.ok === true) return !data.name || data.name === name ? data : null;
  if (!name) return null;
  try {
    const result = JSON.parse(header.body);
    return result?.status === 'added' && result.name === name && isSafeConversationId(result.conversation_id) ? result : null;
  } catch { return null; }
}

function swarmReceipt(entry, call) {
  const args = call.args;
  if (args?.action !== 'add' || typeof args.name !== 'string' || Array.isArray(args.tasks)) return null;
  const result = swarmCreation(entry, args.name);
  if (result?.name !== args.name || !isSafeConversationId(result.conversation_id)) return null;
  return { id: digest(result.conversation_id), name: result.name, request: call.callKey, ...dispatchTier(args, call.model) };
}

// AG 同批直接派工可能同用最后一个 spawnStepIndex，不能据此把两个角色归给同一个人。
function dispatchTier(args, parentModel) {
  const tier = unwrapJsonString(args.Model ?? args.model ?? 'inherit');
  if (!gatewayTiers.includes(tier) || (args.model != null && args.Model != null && args.model !== args.Model)) return {};
  return { tier, parentModel };
}

function stripPreToolHookRewritePrefix(body) {
  return String(body || '').replace(
    /^A pre-tool hook changed the arguments of this tool call before it ran\.[^\r\n]*[\r\n \t]+/,
    ''
  );
}

function creationReceipt(body, args, parentModel) {
  const cleanBody = stripPreToolHookRewritePrefix(body);
  const match = /^Created the following subagent:\r?\n(\{[\s\S]*?\})(?:\r?\nThe subagent will send you a message[^\n]*)?$/.exec(cleanBody);
  if (!match) return null;
  try {
    const id = JSON.parse(match[1]).conversationId;
    const typeName = String(unwrapJsonString(args.TypeName || args.typeName || '')).toLowerCase();
    const role = String(unwrapJsonString(args.Role || args.role || '')).trim();
    if (!/^[a-z0-9_-]+$/i.test(id) || !role || !typeName) return null;
    return { id: digest(id), typeName, role, ...dispatchTier(args, parentModel) };
  } catch { return null; }
}

/**
 * 解析 agy-fast apply_edits(bestEffort: true) 部分落盘回执中实际已写入的文件路径集合。
 * 仅接受明确列出在 Applied: 区块下且属于当前调用 args.edits 声明目标内的规范化路径；
 * 输出截断时优先安全读全对应步骤 output.txt，不可读时按 Fail-Closed 仅采纳完整解析出的条目。
 */
function extractPartialApplyEditsPaths(entry, header, rawArgs, root, memberDir, contentTruncated) {
  let text = String(header?.body || '');
  if (contentTruncated && memberDir && Number.isSafeInteger(entry?.step_index) && entry.step_index >= 0) {
    try {
      const spillFile = join(memberDir, 'steps', String(entry.step_index), 'output.txt');
      if (requirePlainPath(spillFile, { optional: true }) && statSync(spillFile).size <= 2 * 1024 * 1024) {
        text = resultHeader(readFileSync(spillFile, 'utf8')).body || text;
      }
    } catch { /* Fail-Closed: 回退当前已读正文 */ }
  }
  if (!/Partial edit applied\b/i.test(text)) return null;
  const appliedMatch = /(?:^|\r?\n)Applied:\r?\n([\s\S]*)/.exec(text);
  if (!appliedMatch) return null;
  const args = unwrapJsonObject(rawArgs);
  const cwd = String(unwrapJsonString(args?.cwd || '')).trim();
  const appliedKeys = new Set();
  for (const rawLine of appliedMatch[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('-')) break;
    const item = /^-\s+(.+?):\s+(?:updated|created|unchanged|written)\b/i.exec(line);
    if (!item) continue;
    const rawPath = item[1].trim();
    if (!rawPath) continue;
    const full = cwd && !isAbsolute(rawPath) ? join(cwd, rawPath) : rawPath;
    const rel = local(root, full);
    if (rel) appliedKeys.add(normPathKey(rel));
  }
  return appliedKeys.size > 0 ? appliedKeys : null;
}

function batchCheckArgs(name, args = {}) {
  if (BATCH_CHECK_TOOLS.has(name)) return args;
  if (name === 'call_mcp_tool' && /^(?:fast_)?run_checks$/i.test(String(unwrapJsonString(args.ToolName ?? args.toolName ?? '')))) {
    return unwrapJsonObject(args.Arguments ?? args.arguments ?? {});
  }
  return null;
}

function batchSearchArgs(name, args = {}) {
  if (BATCH_SEARCH_TOOLS.has(name)) return args;
  if (name === 'call_mcp_tool' && /^(?:fast_)?batch_search$/i.test(String(unwrapJsonString(args.ToolName ?? args.toolName ?? '')))) {
    return unwrapJsonObject(args.Arguments ?? args.arguments ?? {});
  }
  return null;
}

// 多工具无编号时只接受宿主的连续、有序、等长批次。缺项不把下一轮成功借给上一轮。
export function collectBlueprintReceipts(entries, root, { memberDir, extraRepoRoots = [], committedHeadByRoot = null } = {}) {
  const out = [];
  let batch, pending = [], requests = [];
  const bgCommandsByTaskId = new Map(); // taskId -> { command, cwd, model, at }
  const seenSpillPathKeys = new Set(); // 同一成员转录内由 fast_batch_search 官方声明的 spill 文件路径键

  const incomplete = () => {
    if (!batch?.remaining.size) return;
    // 不能因缺了某一项回执，把早先的成功视为新一轮验证成功。
    for (const call of requests) {
      if (call.name === 'run_command') {
        const command = String(call.args?.CommandLine || '').trim();
        if (out.some(r => r.command === command)) out.push({ name: call.name, command, cwd: call.args?.Cwd || call.args?.WorkingDirectory || '', at: call.at, passed: false });
      } else {
        const args = batchCheckArgs(String(call.name || '').trim().toLowerCase(), call.args);
        if (!args) continue;
        for (const { command, cwd } of batchCheckSpecs(args)) {
          if (command && out.some(r => r.command === command)) {
            out.push({ name: 'run_command', fromBatchTool: true, command, cwd, at: call.at, passed: false });
          }
        }
      }
    }
  };

  for (let entry of entries) {
    if (entry.type === 'SYSTEM_MESSAGE') {
      entry = hostTaskResult(entry, memberDir, bgCommandsByTaskId);
      if (!entry) continue;
    }
    if (entry.type === 'PLANNER_RESPONSE') {
      incomplete();
      pending = [];
      const rawCreatedAt = typeof entry.created_at === 'string' ? entry.created_at : '';
      const atTruncatedToSecond = rawCreatedAt.trim() !== '' && !/\.\d+/.test(rawCreatedAt);
      requests = (entry.tool_calls || []).map(call => ({ ...call, model: entry.model,
        at: Date.parse(rawCreatedAt), atTruncatedToSecond, callKey: toolCallKey(call.id ?? call.tool_call_id) }));
      batch = pendingToolBatch(requests);
      continue;
    }
    // 后台命令异步终态通知（非定时提醒）回填绑定到对应 taskId，不串单
    if (entry.type === 'SYSTEM_NOTIFICATION' || entry.type === 'TASK_COMPLETION') {
      const rawBody = String(entry.content || '').trim();
      const header = resultHeader(entry.content);
      if (isTimerNotificationBody(rawBody) || isTimerNotificationBody(header.body)) continue;
      const taskId = String(entry.task_id ?? entry.taskId ?? (extractBackgroundTaskId(rawBody) || extractBackgroundTaskId(header.body))).trim();
      const tracked = taskId ? bgCommandsByTaskId.get(taskId) : null;
      if (tracked) {
        const cls = classifyToolResult(entry.hostEnvelope ? { ...entry, content: taskBody(resultHeader(entry.content).body) } : entry, { command: true });
        const explicitCode = entry.exit_code ?? entry.exitCode ?? commandExitCode(header.body);
        const isTruncated = Boolean(entry.truncated_fields?.includes('content') || header.truncated);
        const passed = cls === 'completed' && explicitCode === 0 && !isTruncated;
        const bgOperations = extractCommandOperations(tracked.command, tracked.cwd, root, {
          passed,
          explicitExit: explicitCode,
          entry,
          body: header.body
        });
        out.push({
          name: 'run_command',
          taskId,
          model: tracked.model,
          at: tracked.at,
          completedAt: Date.parse(header.completed || entry.created_at),
          passed,
          ...testOutcome(header.body),
          patches: [],
          path: '',
          ...(!isTruncated ? acceptanceReceiptFields(header.body) : {}),
          command: tracked.command,
          ...(bgOperations.length ? { operations: bgOperations } : {}),
          cwd: tracked.cwd,
          report: ''
        });
        if (memberDir) trackReviewRead(out.at(-1), entry, {}, memberDir, null, cls === 'completed');
        if (cls !== 'started' && cls !== 'request') bgCommandsByTaskId.delete(taskId);
      }
      continue;
    }
    if (!batch || entry.type !== 'GENERIC') continue;
    const call = batch.take(entry);
    if (!call) continue;
    const { name, args = {}, model, at } = call;
    const lowerName = String(name || '').trim().toLowerCase();
    const header = resultHeader(entry.content);
    const rawCompleted = header.completed || entry.created_at || '';
    const completedAt = Date.parse(rawCompleted);
    const completedAtTruncatedToSecond = typeof rawCompleted === 'string' && rawCompleted.trim() !== '' && !/\.\d+/.test(rawCompleted);

    const innerArgs = batchCheckArgs(lowerName, args);
    if (innerArgs) {
      pending.push(...parseBatchCheckReceipts({ args: innerArgs, header, entry, model, at, completedAt,
        readFields: text => ({ ...acceptanceReceiptFields(text), ...testOutcome(text) }) }));
      if (!batch.remaining.size) {
        out.push(...pending);
        pending = [];
        batch = null;
      }
      continue;
    }

    const command = lowerName === 'run_command';
    const cls = classifyToolResult(entry, { command });
    const range = lowerName === 'read_file' && /^Showing lines (\d+)-(\d+) of (\d+)\b/.exec(header.body);
    const explicitExit = entry.exit_code ?? entry.exitCode ?? (command ? commandExitCode(header.body) : null);
    const contentTruncated = Boolean(entry.truncated_fields?.includes('content') || header.truncated);
    const partialRange = lowerName === 'read_file' && !range && entry.status === 'DONE' && cls === 'completed' && !contentTruncated
      ? parsePartialReadDeliveredRange(rawResultBody(entry.content), args)
      : null;
    const rawReadPathForPassed = lowerName === 'read_file'
      ? String(unwrapJsonString(args.Path ?? args.TargetFile ?? args.path ?? args.filePath ?? '')).trim()
      : '';
    const isImageReadTarget = lowerName === 'read_file' && /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(rawReadPathForPassed);
    const passed = entry.status === 'DONE' && cls === 'completed' &&
      (!command || (explicitExit === 0 && !contentTruncated)) &&
      (lowerName !== 'read_file' || (!contentTruncated && (Boolean(range) || isImageReadTarget)));
    const cmd = command ? String(args.CommandLine || '').trim() : '';
    const cwd = args.Cwd || args.WorkingDirectory || '';

    if (command && cls === 'started') {
      const taskId = String(entry.task_id ?? entry.taskId ?? extractBackgroundTaskId(header.body)).trim();
      if (taskId) {
        bgCommandsByTaskId.set(taskId, { command: cmd, cwd, model, at, step: entry.step_index });
        batch.remaining.delete(call);
      }
    }

    // 追踪 read_board 的起始 seq 与通配频道（用于判断 Swarm 审查员是否读取了历史公告板）
    const readBoardSince = lowerName === 'read_board'
      ? Number(args.since ?? args.Since ?? NaN)
      : NaN;
    const readBoardChannel = lowerName === 'read_board'
      ? String(unwrapJsonString(args.channel ?? args.Channel ?? '')).trim()
      : '';

    // 只收命令实际返回的补丁文件头。--stat、空差异、截断、跨仓 -C 或非白名单选项均不可替代覆盖。
    const diff = command && reviewDiff(cmd, cwd, root);
    const reviewRead = passed && !contentTruncated && !entry.truncated_fields?.length &&
      ((diff && commandExitCode(header.body) === 0) ||
       (name === 'manage_task' && (args.Action ?? args.action) === 'status'));
    const isWorkingTreeGitDiffCmd = passed && !contentTruncated &&
      (reviewRead || validateWorkingTreeGitDiffCommand(cmd, cwd, root));
    const patches = isWorkingTreeGitDiffCmd
      ? [...header.body.matchAll(/^--- (?:a\/(.+)|\/dev\/null)\r?\n\+\+\+ (?:b\/(.+)|\/dev\/null)\r?\n@@ /gm)]
        .map(m => local(root, (m[2] || m[1]).trimEnd())).filter(Boolean) : [];
    const cmdDiffEvidence = isWorkingTreeGitDiffCmd && root
      ? parseUnifiedDiffHunks(header.body, root, local)
      : null;

    // 仅服务于日常审查：提取 fast_batch_search(type="git") 完整送达的 hunk，绝不设置 reviewRead，不影响 Swarm 工程终审。
    const searchArgs = batchSearchArgs(lowerName, args);
    const batchDiffEvidence = searchArgs && root && entry.status === 'DONE' && cls === 'completed' && !contentTruncated
      ? extractBatchSearchDiffEvidence(searchArgs, header.body, root, local)
      : null;
    const batchSpillInfo = searchArgs && entry.status === 'DONE' && cls === 'completed' && !contentTruncated
      ? extractBatchSearchSpillInfo(header.body)
      : null;
    if (batchSpillInfo?.pathKey) {
      seenSpillPathKeys.add(batchSpillInfo.pathKey);
    }

    // 跨仓只读证据（仅日常多仓核验传入 extraRepoRoots 时启用，Swarm 零开销）
    let extraDiffHunks = null;
    let extraDiffDeleted = null;
    let extraBatchDiffHunks = null;
    let extraBatchDiffDeleted = null;
    if (Array.isArray(extraRepoRoots) && extraRepoRoots.length > 0 && entry.status === 'DONE' && cls === 'completed' && !contentTruncated) {
      const mergeToAbsMap = (targetMap, parsedMap, repoRoot) => {
        for (const [rk, ranges] of parsedMap) {
          const ak = absPathKey(join(repoRoot, rk));
          if (!ak) continue;
          if (!targetMap.has(ak)) targetMap.set(ak, []);
          targetMap.get(ak).push(...ranges);
        }
      };
      if (command && passed) {
        for (const extRoot of extraRepoRoots) {
          // 跨仓必须显式指定 cwd 或 -C <extRoot>，绝不拿主仓默认 cwd 冒充跨仓同名相对路径
          if (!extRoot || !validateWorkingTreeGitDiffCommand(cmd, cwd, extRoot, { requireExplicitRoot: true })) continue;
          const parsed = parseUnifiedDiffHunks(header.body, extRoot, local);
          if (parsed.hunksByFile.size) {
            if (!extraDiffHunks) extraDiffHunks = new Map();
            mergeToAbsMap(extraDiffHunks, parsed.hunksByFile, extRoot);
          }
          if (parsed.deletedFiles.size) {
            if (!extraDiffDeleted) extraDiffDeleted = new Set();
            for (const rk of parsed.deletedFiles) extraDiffDeleted.add(absPathKey(join(extRoot, rk)));
          }
        }
      }
      if (searchArgs) {
        for (const extRoot of extraRepoRoots) {
          if (!extRoot) continue;
          const parsed = extractBatchSearchDiffEvidence(searchArgs, header.body, extRoot, local, { requireExplicitRoot: true });
          if (parsed.hunksByFile.size) {
            if (!extraBatchDiffHunks) extraBatchDiffHunks = new Map();
            mergeToAbsMap(extraBatchDiffHunks, parsed.hunksByFile, extRoot);
          }
          if (parsed.deletedFiles.size) {
            if (!extraBatchDiffDeleted) extraBatchDiffDeleted = new Set();
            for (const rk of parsed.deletedFiles) extraBatchDiffDeleted.add(absPathKey(join(extRoot, rk)));
          }
        }
      }
    }

    // 已提交干净工作树的 HEAD `git show` 精准证据（仅日常核验传入 committedHeadByRoot 时启用，且绝不混入脏树 diffHunks）
    let committedShowHunks = null;
    let committedShowDeleted = null;
    if (committedHeadByRoot instanceof Map && committedHeadByRoot.size > 0 && entry.status === 'DONE' && cls === 'completed' && !contentTruncated) {
      const primaryKeyForShow = root ? absPathKey(root) : '';
      const mergeShowToAbs = (parsed, repoRoot) => {
        if (parsed.hunksByFile.size) {
          if (!committedShowHunks) committedShowHunks = new Map();
          for (const [rk, ranges] of parsed.hunksByFile) {
            const ak = absPathKey(join(repoRoot, rk));
            if (!ak) continue;
            if (!committedShowHunks.has(ak)) committedShowHunks.set(ak, []);
            committedShowHunks.get(ak).push(...ranges);
          }
        }
        if (parsed.deletedFiles.size) {
          if (!committedShowDeleted) committedShowDeleted = new Set();
          for (const rk of parsed.deletedFiles) committedShowDeleted.add(absPathKey(join(repoRoot, rk)));
        }
      };
      if (command && passed) {
        for (const [repoRoot, headSha] of committedHeadByRoot) {
          const requireExplicitRoot = !primaryKeyForShow || absPathKey(repoRoot) !== primaryKeyForShow;
          if (!validateCommittedHeadShowCommand(cmd, cwd, repoRoot, headSha, { requireExplicitRoot })) continue;
          mergeShowToAbs(parseUnifiedDiffHunks(header.body, repoRoot, local), repoRoot);
        }
      }
      if (searchArgs) {
        for (const [repoRoot, headSha] of committedHeadByRoot) {
          const requireExplicitRoot = !primaryKeyForShow || absPathKey(repoRoot) !== primaryKeyForShow;
          mergeShowToAbs(extractBatchSearchHeadShowEvidence(searchArgs, header.body, repoRoot, local, headSha, { requireExplicitRoot }), repoRoot);
        }
      }
    }

    const rawReadTarget = lowerName === 'read_file'
      ? String(unwrapJsonString(args.Path ?? args.TargetFile ?? args.path ?? args.filePath ?? '')).trim()
      : '';
    let normalizedReadTarget = rawReadTarget;
    if (normalizedReadTarget.startsWith('file:')) {
      try { normalizedReadTarget = fileURLToPath(normalizedReadTarget); } catch { normalizedReadTarget = ''; }
    }
    const rawAbsPath = normalizedReadTarget
      ? (isAbsolute(normalizedReadTarget) || /^[A-Za-z]:[\\/]/.test(normalizedReadTarget)
          ? resolve(normalizedReadTarget)
          : (root ? resolve(root, normalizedReadTarget) : ''))
      : '';
    const readAbsKey = lowerName === 'read_file' && rawAbsPath ? absPathKey(rawAbsPath) : '';
    const spillReadChunk = readAbsKey && seenSpillPathKeys.has(readAbsKey) &&
      entry.status === 'DONE' && cls === 'completed' && !contentTruncated
      ? extractReadFileDeliveredSpillChunk(rawResultBody(entry.content), args)
      : null;

    const operations = command
      ? extractCommandOperations(cmd, cwd, root, { passed, explicitExit, entry, body: header.body })
      : [];
    // 严格只读工作树 git diff（必须带 --no-ext-diff --no-textconv 且无 fatal/error 预览），仅记录目标路径供现存目标文件豁免，绝不替代 read_file 全文读回。
    const safeDiff = command && !operations.length && entry.status === 'DONE' &&
      (cls === 'completed' || (cls === 'unknown' && contentTruncated && explicitExit == null)) &&
      (explicitExit === 0 || (contentTruncated && explicitExit == null)) &&
      !/^(?:fatal:|error:)/im.test(header.body)
      ? (diff || isSafeReadOnlyGitDiff(cmd, cwd, root))
      : null;
    const safeReadOnlyDiffPaths = safeDiff?.paths?.length ? safeDiff.paths : null;
    const isBatchApplyTool = BATCH_EDIT_TOOLS.has(lowerName) ||
      (lowerName === 'call_mcp_tool' && /^(?:fast_)?apply_edits$/i.test(String(unwrapJsonString(args.ToolName ?? args.toolName ?? ''))));
    const batchApplyArgs = isBatchApplyTool
      ? (lowerName === 'call_mcp_tool' ? unwrapJsonObject(args.Arguments ?? args.arguments ?? {}) : args)
      : null;
    const writeEntries = ALL_WRITE_TOOLS.has(lowerName)
      ? extractWriteEntriesFromArgs(lowerName, args, root)
      : (isBatchApplyTool
          ? extractWriteEntriesFromArgs('fast_apply_edits', batchApplyArgs, root)
          : []);
    const partialAppliedKeys = isBatchApplyTool && !passed && writeEntries.length > 0
      ? extractPartialApplyEditsPaths(entry, header, batchApplyArgs, root, memberDir, contentTruncated)
      : null;

    if (writeEntries.length > 1) {
      for (const we of writeEntries) {
        const entryPassed = passed || Boolean(partialAppliedKeys && we.path && partialAppliedKeys.has(normPathKey(we.path)));
        pending.push({
          name: lowerName === 'call_mcp_tool' ? 'fast_apply_edits' : name,
          model, at, completedAt, passed: entryPassed, patches: [], path: we.path,
          ...(we.outOfWorkspaceTarget ? { outOfWorkspaceTarget: we.outOfWorkspaceTarget } : {}),
          ...(call.atTruncatedToSecond ? { atTruncatedToSecond: true } : {}),
          command: '', cwd: '', skipped: false, report: ''
        });
      }
    } else {
      const singlePassed = writeEntries.length === 1 && partialAppliedKeys
        ? (passed || Boolean(writeEntries[0].path && partialAppliedKeys.has(normPathKey(writeEntries[0].path))))
        : passed;
      const sendMsgText = name === 'send_message' && singlePassed
        ? String(unwrapJsonString(args.Message ?? args.message ?? '')).trim()
        : '';
      let browserShotRawAbs = '';
      let browserHasConsoleCheck = false;
      if (lowerName === 'webview_browser' && singlePassed) {
        const bodyStr = String(header.body || '').trim();
        const stepMatch = /^\[Browser Step \d+\]\r?\n([^\r\n]+)/.exec(bodyStr);
        const jsonCandidate = stepMatch ? stepMatch[1] : bodyStr;
        try {
          const parsed = JSON.parse(jsonCandidate);
          if (parsed && typeof parsed === 'object' && parsed.ok !== false && !parsed.error) {
            const shot = String(parsed.screenshot || parsed.screenshotPath || parsed.value?.screenshot || '').trim();
            if (shot && /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(shot)) {
              browserShotRawAbs = isAbsolute(shot) || /^[A-Za-z]:[\\/]/.test(shot)
                ? resolve(shot)
                : (root ? resolve(root, shot) : '');
            }
            if (
              Object.hasOwn(parsed, 'consoleErrors') ||
              Object.hasOwn(parsed, 'console_errors') ||
              Object.hasOwn(parsed, 'console') ||
              Object.hasOwn(parsed.value || {}, 'consoleErrors') ||
              Object.hasOwn(parsed.value || {}, 'console_errors')
            ) {
              browserHasConsoleCheck = true;
            }
          }
        } catch { /* 非结构化浏览器回执不作为截图或控制台证据 */ }
      }
      const effectiveRawAbsPath = rawAbsPath || browserShotRawAbs;
      pending.push({
        name: lowerName === 'call_mcp_tool' && writeEntries.length === 1 ? 'fast_apply_edits' : name,
        model, at, passed: singlePassed, patches,
        ...(call.atTruncatedToSecond ? { atTruncatedToSecond: true } : {}),
        ...(name === 'swarm' && singlePassed ? { swarm: swarmReceipt(entry, call) } : {}),
        ...(name === 'invoke_subagent' && singlePassed ? { created: (() => { const c = creationReceipt(header.body, args, call.model); return c ? { ...c, request: call.callKey } : null; })() } : {}),
        ...(name === 'send_message' && singlePassed && sendMsgText
          ? { recipient: digest(String(unwrapJsonString(args.Recipient ?? args.recipient ?? ''))) } : {}),
        ...(browserHasConsoleCheck ? { hasConsoleCheck: true } : {}),
        ...(Number.isFinite(readBoardSince) ? { readBoardSince } : {}),
        ...(readBoardChannel ? { readBoardChannel } : {}),
        completedAt,
        ...(completedAtTruncatedToSecond ? { completedAtTruncatedToSecond: true } : {}),
        ...(range ? { range: range.slice(1).map(Number) } : {}),
        ...(partialRange ? { partialRange } : {}),
        ...(cmdDiffEvidence?.hunksByFile?.size ? { diffHunks: cmdDiffEvidence.hunksByFile } : {}),
        ...(cmdDiffEvidence?.deletedFiles?.size ? { diffDeleted: cmdDiffEvidence.deletedFiles } : {}),
        ...(batchDiffEvidence?.hunksByFile?.size ? { batchDiffHunks: batchDiffEvidence.hunksByFile } : {}),
        ...(batchDiffEvidence?.deletedFiles?.size ? { batchDiffDeleted: batchDiffEvidence.deletedFiles } : {}),
        ...(batchSpillInfo ? { batchSpill: { pathKey: batchSpillInfo.pathKey, inlineLines: batchSpillInfo.inlineLines, searchArgs } } : {}),
        ...(spillReadChunk ? { spillRead: { pathKey: readAbsKey, chunk: spillReadChunk } } : {}),
        ...(extraDiffHunks?.size ? { extraDiffHunks } : {}),
        ...(extraDiffDeleted?.size ? { extraDiffDeleted } : {}),
        ...(extraBatchDiffHunks?.size ? { extraBatchDiffHunks } : {}),
        ...(extraBatchDiffDeleted?.size ? { extraBatchDiffDeleted } : {}),
        ...(committedShowHunks?.size ? { committedShowHunks } : {}),
        ...(committedShowDeleted?.size ? { committedShowDeleted } : {}),
        ...(effectiveRawAbsPath ? { rawAbsPath: effectiveRawAbsPath } : {}),
        path: writeEntries[0] ? writeEntries[0].path : local(root, args.Path ?? args.TargetFile ?? args.path ?? args.filePath ?? browserShotRawAbs),
        ...(writeEntries[0]?.outOfWorkspaceTarget ? { outOfWorkspaceTarget: writeEntries[0].outOfWorkspaceTarget } : {}),
        command: cmd,
        ...(operations.length ? { operations } : {}),
        ...(reviewRead ? { reviewRead: true } : {}),
        ...(safeReadOnlyDiffPaths ? { safeReadOnlyDiffPaths } : {}),
        ...(command && cls === 'started' ? { started: true, taskId: String(entry.task_id ?? entry.taskId ?? extractBackgroundTaskId(header.body)).trim() } : {}),
        ...(command && !contentTruncated ? acceptanceReceiptFields(header.body) : {}),
        cwd,
        ...(command ? testOutcome(header.body) : { skipped: false }),
        report: name === 'post_message'
          ? String(args.text || '').trim()
          : (name === 'send_message' ? sendMsgText : '')
      });
      if (memberDir) {
        trackReviewRead(pending.at(-1), entry, args, memberDir, diff, entry.status === 'DONE' && cls === 'completed');
        trackScratch(pending.at(-1), args, root, header.body, !entry.truncated_fields?.length);
      }
    }

    if (!batch.remaining.size) {
      out.push(...pending);
      pending = [];
      batch = null;
    }
  }
  incomplete();
  if (bgCommandsByTaskId.size) for (const r of out) {
    if (r.started && bgCommandsByTaskId.has(r.taskId)) r.progressAt = taskProgress(memberDir, r.taskId);
  }
  return out;
}

// 独立审查可以分段读取。行号来自完成回执，不采信请求的 EndLine 或正文中引用的行号。
function reviewedFiles(receipts, reportAt) {
  const paths = new Map();
  for (const r of receipts) {
    if (r.name !== 'read_file' || !r.path || !(r.at <= reportAt && (r.completedAt ?? r.at) <= reportAt)) continue;
    if (!Array.isArray(r.range)) continue;
    const key = normPathKey(r.path);
    if (!paths.has(key)) paths.set(key, []);
    paths.get(key).push(r.range);
  }
  const verified = [];
  for (const [key, ranges] of paths) {
    const total = ranges[0][2];
    let through = 0;
    for (const [start, end, size] of ranges.sort((a, b) => a[0] - b[0])) {
      if (size !== total || start < 1 || start > through + 1 || end < start || end > total) { through = 0; break; }
      through = Math.max(through, end);
    }
    if (through > 0 && through === total) verified.push(key);
  }
  return verified;
}

function readDescriptor(row, dir) {
  if (!/^[\w-]+$/.test(row.parentConversationId)) return null;
  const file = join(dir, 'brain', row.parentConversationId, '.system_generated', 'subagents', row.conversationId + '.json');
  if (!requirePlainPath(file, { optional: true })) return null;
  if (statSync(file).size > 128 * 1024) throw Error();
  const descriptor = JSON.parse(readFileSync(file, 'utf8'));
  if (descriptor.conversationId !== row.conversationId || !descriptor.subagentDescriptor) throw Error();
  return descriptor.subagentDescriptor;
}

/**
 * 统一解析成员逻辑角色名：Swarm Worker 取 agentName（或剥离 Swarm Worker(...) 包装），
 * invoke_subagent 子代理优先取 subagentDescriptor.role（避免 DB 中固定落盘的 typeName 如 self/research 掩盖真实角色）。
 */
export function resolveMemberRoleName(row, descriptor = null) {
  const desc = descriptor ?? row?.descriptor ?? null;
  const role = String(desc?.role || '').trim();
  if (role) {
    if (String(desc?.typeName || '').trim().toLowerCase() === 'worker') {
      const m = /^Swarm Worker\s*\((.+)\)$/i.exec(role);
      if (m && m[1].trim()) return m[1].trim();
    }
    return role;
  }
  return String(row?.agentName ?? row?.name ?? '').trim();
}

export function readSubagentDescriptor(row, agRoot) {
  try {
    return readDescriptor(row, agRoot);
  } catch {
    return null;
  }
}

export function isReadOnlyOrSandboxMember(row, descriptor = null) {
  const desc = descriptor ?? row?.descriptor ?? null;
  const typeLower = String(desc?.typeName || row?.agentName || row?.name || '').trim().toLowerCase();
  return READ_ONLY_OR_SANDBOX_SUBAGENTS.has(typeLower);
}

function isVerdictReceipt(r, rootHashSet) {
  if (!r || !r.passed || typeof r.report !== 'string' || !r.report) return false;
  if (r.name === 'post_message') return true;
  return r.name === 'send_message' && Boolean(r.recipient && rootHashSet?.has(r.recipient));
}

function parseRootApprovalDirectiveLine(line, { projectId, at }) {
  const [action, requirementId, candidateDigest, target, startsAt, endsAt, extra] = line.trim().split(/\s+/);
  if (action === '批准调度修订' && !candidateDigest && /^[a-f0-9]{64}$/.test(requirementId)) {
    return { kind: 'revision', item: { signature: requirementId, at } };
  }
  if (action === '验收签认' && target && !startsAt) {
    return { kind: 'signoff', item: { requirementId, candidateDigest, reportDigest: target, signerId: digest(['host-user', projectId]), at } };
  }
  if (action === '生产验收授权' && endsAt && !extra) {
    return { kind: 'authorization', item: { requirementId, candidateDigest, target, authorizedAt: at, startsAt: Date.parse(startsAt), endsAt: Date.parse(endsAt) } };
  }
  if (action === '批准续修' && requirementId && candidateDigest && target && !startsAt) {
    if (/^[1-5]$/.test(candidateDigest) && /^[a-f0-9]{64}$/.test(target)) {
      return { kind: 'repairApproval', item: { sliceId: requirementId, extraRounds: Number(candidateDigest), signature: target, at } };
    }
  }
  if (action === '收敛放行' && requirementId && candidateDigest && !target && /^[a-f0-9]{64}$/.test(candidateDigest)) {
    return { kind: 'convergeApproval', item: { sliceId: requirementId, signature: candidateDigest, at } };
  }
  if (action === '确认写入归属' && requirementId && candidateDigest && !target && /^[a-f0-9]{64}$/.test(candidateDigest)) {
    return { kind: 'writeAck', item: { sliceId: requirementId, signature: candidateDigest, at } };
  }
  return null;
}

const READ_ONLY_MCP_SERVER_TOOLS = Object.freeze([
  [/^(?:agy-fast_fast|agy-fast)$/i, /^(?:fast_)?(?:batch_search|quick_outline|read_slices|read_files?)$/i],
  [/^codegraph$/i, /^(?:codegraph_)?(?:explore|search|callers|callees|impact|node|status|files)$/i],
  [/^(?:tiangong_tiangong|tiangong)$/i, /^(?:tiangong_)?(?:memory_(?:get|search)|dev_server_(?:list|logs))$/i],
  [/^(?:microsoft-docs_microsoft-learn|microsoft-docs)$/i, /^microsoft_(?:docs_(?:search|fetch)|code_sample_search)$/i]
]);
const READ_ONLY_DIRECT_MCP_TOOL_RE = /^mcp_+(?:agy-fast_fast_(?:batch_search|quick_outline|read_slices|read_files?)|codegraph_codegraph_(?:explore|search|callers|callees|impact|node|status|files)|tiangong_tiangong_(?:memory_(?:get|search)|dev_server_(?:list|logs))|microsoft-docs_microsoft-learn_microsoft_(?:docs_(?:search|fetch)|code_sample_search))$/i;

function isAllowedReadOnlyCallMcpTool(serverName, toolName) {
  const s = String(serverName || '').trim();
  const t = String(toolName || '').trim();
  if (!s || !t) return false;
  return READ_ONLY_MCP_SERVER_TOOLS.some(([sRe, tRe]) => sRe.test(s) && tRe.test(t));
}
const SAFE_SHELL_META_RE = /[><|;&`\r\n]|\$\(/;
const READ_ONLY_GIT_SUBCMDS = new Set(['diff', 'status', 'show', 'log', 'rev-parse']);
const UNSAFE_GIT_TOKEN_RE = /^(?:-c(?:=.*)?|--output(?:=.*)?|--ext-diff|--exec-path(?:=.*)?|--config-env(?:=.*)?|--textconv|--git-dir(?:=.*)?|--work-tree(?:=.*)?)$/i;

function tokenizeSimpleShellArgs(rawCmd) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s"']+)/g;
  let match;
  let lastEnd = 0;
  let current = '';
  while ((match = re.exec(rawCmd)) !== null) {
    const gap = rawCmd.slice(lastEnd, match.index);
    if (gap.length > 0 && /\s/.test(gap)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    }
    current += match[1] ?? match[2] ?? match[3] ?? '';
    lastEnd = match.index + match[0].length;
  }
  if (current) tokens.push(current);
  // 未闭合引号直接判不安全
  const strippedEscaped = rawCmd.replace(/\\["']/g, '');
  let inSingle = false;
  let inDouble = false;
  for (const ch of strippedEscaped) {
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
  }
  if (inSingle || inDouble) return null;
  return tokens;
}

function isSafeReadOnlyShellCommand(rawCmd) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd) return false;
  if (SAFE_SHELL_META_RE.test(cmd)) return false;
  const tokens = tokenizeSimpleShellArgs(cmd);
  if (!tokens || tokens.length < 2) return false;
  if (tokens[0].toLowerCase() !== 'git') return false;
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '-C') {
      idx += 2;
      continue;
    }
    break;
  }
  const subcmd = String(tokens[idx] || '').toLowerCase();
  if (!READ_ONLY_GIT_SUBCMDS.has(subcmd)) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    if (UNSAFE_GIT_TOKEN_RE.test(tokens[i])) return false;
  }
  return true;
}

function hasMutatingReviewToolCall(replies, receipts) {
  if (Array.isArray(receipts) && receipts.some((r) => isWriteReceipt(r))) return true;
  for (const e of replies || []) {
    for (const c of (e?.tool_calls || [])) {
      const name = String(c?.name || '').trim();
      const lower = name.toLowerCase();
      if (
        isWriteToolName(lower) ||
        /(?:apply_edits|apply_patch|patch_file|write_to_file|run_checks|invoke_subagent|run_workflow|^swarm$)/i.test(lower)
      ) {
        return true;
      }
      if (lower === 'call_mcp_tool') {
        const args = unwrapJsonObject(c?.args ?? c?.arguments ?? c?.input ?? {});
        const innerServer = String(unwrapJsonString(args.ServerName ?? args.serverName ?? '')).trim();
        const innerTool = String(unwrapJsonString(args.ToolName ?? args.toolName ?? '')).trim();
        if (!isAllowedReadOnlyCallMcpTool(innerServer, innerTool)) {
          return true;
        }
      } else if (lower.startsWith('mcp_')) {
        const normalizedMcp = lower.replace(/__/g, '_');
        if (!READ_ONLY_DIRECT_MCP_TOOL_RE.test(normalizedMcp)) {
          return true;
        }
      } else if (lower === 'run_command') {
        const args = unwrapJsonObject(c?.args ?? c?.arguments ?? c?.input ?? {});
        const cmd = String(unwrapJsonString(args.CommandLine ?? args.command ?? args.cmd ?? '')).trim();
        if (!isSafeReadOnlyShellCommand(cmd)) {
          return true;
        }
      }
    }
  }
  return false;
}

function readMember(row, dir, root, receiptOpts = {}) {
  if (!/^[\w-]+$/.test(row.conversationId)) throw Error();
  const memberDir = join(dir, 'brain', row.conversationId, '.system_generated');
  const file = join(memberDir, 'logs', 'transcript_full.jsonl');
  requirePlainPath(file);
  if (statSync(file).size > 32 * 1024 * 1024) throw Error();
  const entries = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const replies = entries.filter(e => e.type === 'PLANNER_RESPONSE');
  const receipts = collectBlueprintReceipts(entries, root, { memberDir, ...receiptOpts });
  // 只有根会话的完整、独立签认用户输入可以签认（允许同条消息多行粘贴多条纯口令，兼容宿主尾部附加的元数据/设置变更标签；夹杂普通对话行或引文整条拒收）。
  const signoffs = [], authorizations = [], revisions = [];
  const repairApprovals = [], convergeApprovals = [], writeAcks = [];
  if (!row.parentConversationId) for (const e of entries) {
    if (e.type !== 'USER_INPUT' || e.truncated_fields?.length || e.status !== 'DONE') continue;
    const body = /^<USER_REQUEST>\s*([^<>]+?)\s*<\/USER_REQUEST>(?:\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>)*\s*$/.exec(String(e.content || '').trim())?.[1];
    const at = Date.parse(e.created_at);
    if (!body || !Number.isFinite(at)) continue;
    const rawLines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!rawLines.length || rawLines.length > 16) continue;
    const parsed = rawLines.map(line => parseRootApprovalDirectiveLine(line, { projectId: row.projectId, at }));
    if (parsed.some(p => !p)) continue;
    for (const entry of parsed) {
      if (entry.kind === 'revision') revisions.push(entry.item);
      else if (entry.kind === 'signoff') signoffs.push(entry.item);
      else if (entry.kind === 'authorization') authorizations.push(entry.item);
      else if (entry.kind === 'repairApproval') repairApprovals.push(entry.item);
      else if (entry.kind === 'convergeApproval') convergeApprovals.push(entry.item);
      else if (entry.kind === 'writeAck') writeAcks.push(entry.item);
    }
  }
  return { id: digest(row.conversationId), name: row.agentName, parent: row.parentConversationId,
    idle: row.status === 'CASCADE_RUN_STATUS_IDLE' && !row.notFullyIdle, killed: row.killed,
    descriptor: readDescriptor(row, dir), signoffs, authorizations, revisions,
    repairApprovals, convergeApprovals, writeAcks,
    models: [...new Set(replies.map(e => e.model))], receipts,
    hasMutatingActivity: hasMutatingReviewToolCall(replies, receipts),
    tools: replies.flatMap(e => (e.tool_calls || []).map(c => c.name)), first: Date.parse(entries[0]?.created_at) };
}

const readOnly = new Set(['read_file', 'list_dir', 'grep_search', 'find_by_name', 'read_board', 'post_message', 'send_message', 'swarm_wait', 'view_file', 'search_files', 'update_focus']);
const writes = ALL_WRITE_TOOLS;

function isWriteToolName(name) {
  return writes.has(String(name || '').trim().toLowerCase());
}

function isExemptFromLandRetirement(member) {
  if (!member) return false;
  if (isSwarmSystemRoleName(member.name)) return true;
  if (String(member.name || '').trim().toLowerCase() === 'browser' && member.idle) return true;
  return false;
}

function coordinatorWroteBusinessFile(coordinator, frozenAt) {
  if (!coordinator || !Array.isArray(coordinator.receipts)) return false;
  return coordinator.receipts.some((r) =>
    isWriteReceipt(r) &&
    isWorkspaceBusinessPath(r.path) &&
    atOrAfterFrozen(r, frozenAt)
  );
}

/**
 * 将本轮写入按真实归属分桶（主工作区 Git 仓 / 跨仓 Git 仓 / 非 Git 外部文件），
 * 并分别采集精准改动行段目标（支持工作区已干净提交的 editSpans / HEAD hunk 还原）。
 */
function buildDailyReviewTargetMap(writes, workspaceRoot, turnStartedAt = 0) {
  const primaryRoot = workspaceRoot ? resolve(workspaceRoot) : '';
  const primaryRootKey = primaryRoot ? absPathKey(primaryRoot) : '';
  const filesByAbsKey = new Map();
  const repoBuckets = new Map(); // repoRootKey -> { repoRoot, entries: Map<normRelKey, { absKey, relPath, writes }> }

  for (const write of writes || []) {
    const raw = String(write?.rawPath || '').trim();
    if (!raw) continue;
    let absPath = '';
    try {
      absPath = (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw))
        ? resolve(raw)
        : (primaryRoot ? resolve(primaryRoot, raw) : resolve(raw));
    } catch {
      continue;
    }
    const absKey = absPathKey(absPath);
    if (!absKey) continue;

    if (!filesByAbsKey.has(absKey)) {
      const inPrimaryRel = primaryRoot ? local(primaryRoot, absPath) : '';
      const detectedRepo = resolveGitRepoRoot(absPath);
      const detectedRepoKey = detectedRepo ? absPathKey(detectedRepo) : '';
      let bucketRoot = '';
      let relPath = absPath;
      let displayPath = absPath.replace(/\\/g, '/');
      if (detectedRepo && (!primaryRootKey || detectedRepoKey !== primaryRootKey)) {
        // 含跨仓与主仓内嵌套独立 Git 子仓，均按其真实仓根分桶
        const extRel = local(detectedRepo, absPath);
        if (extRel) {
          bucketRoot = detectedRepo;
          relPath = extRel;
          if (inPrimaryRel) displayPath = inPrimaryRel;
        }
      } else if (inPrimaryRel) {
        bucketRoot = primaryRoot;
        relPath = inPrimaryRel;
        displayPath = inPrimaryRel;
      }
      filesByAbsKey.set(absKey, { absPath, absKey, bucketRoot, relPath, displayPath, writes: [] });
    }
    filesByAbsKey.get(absKey).writes.push(write);
  }

  for (const meta of filesByAbsKey.values()) {
    if (!meta.bucketRoot) continue;
    const rk = absPathKey(meta.bucketRoot);
    if (!repoBuckets.has(rk)) {
      repoBuckets.set(rk, { repoRoot: meta.bucketRoot, entries: new Map() });
    }
    repoBuckets.get(rk).entries.set(normPathKey(meta.relPath), meta);
  }

  const targetsByAbsKey = new Map();
  const isGitByRootKey = new Map();
  const extraRepoRoots = [];
  const committedHeadByRoot = new Map();

  for (const [rk, bucket] of repoBuckets) {
    if (rk !== primaryRootKey) extraRepoRoots.push(bucket.repoRoot);
    const relPaths = [...bucket.entries.values()].map((m) => m.relPath);
    const writesByRelKey = new Map();
    for (const [relKey, meta] of bucket.entries) {
      writesByRelKey.set(relKey, meta.writes);
    }
    const inspected = inspectWorkspaceDiffTargets(bucket.repoRoot, relPaths, local, {
      writesByKey: writesByRelKey,
      turnStartedAt
    });
    isGitByRootKey.set(rk, Boolean(inspected.isGitRepo));
    for (const [relKey, meta] of bucket.entries) {
      const targetInfo = inspected.targets.get(relKey) || { mode: 'full_file', path: meta.relPath };
      targetsByAbsKey.set(meta.absKey, targetInfo);
      if (targetInfo.cleanCommitted && targetInfo.headSha && !committedHeadByRoot.has(bucket.repoRoot)) {
        committedHeadByRoot.set(bucket.repoRoot, targetInfo.headSha);
      }
    }
  }

  for (const meta of filesByAbsKey.values()) {
    if (meta.bucketRoot) continue;
    targetsByAbsKey.set(meta.absKey, inspectExternalFileTarget(meta.absPath, meta.writes));
  }

  return {
    primaryRoot,
    primaryRootKey,
    filesByAbsKey,
    targetsByAbsKey,
    isGitByRootKey,
    extraRepoRoots,
    committedHeadByRoot
  };
}

/**
 * 供日常审查门禁与 PreInvocation 前置预检提取精确待复核文件与行段清单（多仓/已提交统一口径）。
 */
export function inspectDailyReviewFileGaps({ writes, workspaceRoot = '', turnStartedAt = 0 }) {
  if (!Array.isArray(writes) || writes.length === 0) return { gaps: [] };
  try {
    const { filesByAbsKey, targetsByAbsKey } = buildDailyReviewTargetMap(writes, workspaceRoot, turnStartedAt);
    const gaps = [];
    for (const [absKey, meta] of filesByAbsKey) {
      const targetInfo = targetsByAbsKey.get(absKey);
      gaps.push({
        path: meta.displayPath,
        ranges: Array.isArray(targetInfo?.hunks) ? targetInfo.hunks : [],
        mode: targetInfo?.mode || 'full_file'
      });
    }
    return { gaps };
  } catch {
    return { gaps: [] };
  }
}

// 日常代理不是工程终审。核验本轮真实委托已被独立成员执行、取证并回报，不用角色名或启动回执代替交付。
export function unverifiedReviewFiles({ entries, requests, conversationId, appDataDir, workspaceRoot, writes, exemptPostWrites = [], detailed = false, turnStartedAt = 0, allowReportedRunningIds = null }) {
  if (!requests.length || !conversationId || !writes.length) return null;
  try {
    const targetMap = buildDailyReviewTargetMap(writes, workspaceRoot || '', turnStartedAt);
    const {
      primaryRoot,
      primaryRootKey,
      filesByAbsKey,
      targetsByAbsKey,
      isGitByRootKey,
      extraRepoRoots,
      committedHeadByRoot
    } = targetMap;
    if (filesByAbsKey.size === 0) return null;

    const exemptByAbsKey = new Map();
    for (const write of exemptPostWrites || []) {
      const raw = String(write?.rawPath || '').trim();
      if (!raw) continue;
      const ak = absPathKey(raw, primaryRoot);
      if (!ak) continue;
      if (!exemptByAbsKey.has(ak)) exemptByAbsKey.set(ak, []);
      exemptByAbsKey.get(ak).push(write);
    }

    const receipts = collectBlueprintReceipts(entries, primaryRoot);
    const family = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
    const anchor = family.find(r => r.conversationId === conversationId);
    if (!anchor || anchor.parentConversationId) return null;
    const children = new Map(family.filter(r => r.parentConversationId === conversationId && r.projectId === anchor.projectId)
      .map(r => [digest(r.conversationId), r]));
    const members = new Map();
    const used = new Set();
    const reviewRecords = [];
    const diagnostics = {
      totalRequests: requests.length,
      matchedCount: 0,
      runningCount: 0,
      unmatchedCount: 0,
      missingReportCount: 0,
      mutatingCount: 0,
      validReviewCount: 0
    };

    // 先配对每笔请求的实际子代理，以便为同一子代理的多轮复核划定互不串台的时间窗
    const matchedRequests = [];
    for (const request of requests) {
      const candidates = receipts.filter(r => r.at === request.at && r.passed && !used.has(r) && (request.recipient ?
        r.name === 'send_message' && r.recipient === digest(request.recipient) :
        r.created?.role === request.role && r.created.typeName === request.type));
      if (candidates.length !== 1) {
        diagnostics.unmatchedCount += 1;
        continue;
      }
      const receipt = candidates[0];
      used.add(receipt);
      const childKey = receipt.created?.id || receipt.recipient;
      const child = children.get(childKey);
      if (!child) {
        diagnostics.unmatchedCount += 1;
        continue;
      }
      const reportedMeta = allowReportedRunningIds instanceof Map
        ? allowReportedRunningIds.get(child.conversationId)
        : (allowReportedRunningIds instanceof Set && allowReportedRunningIds.has(child.conversationId) ? { always: true } : null);
      const hasReportAnchor = Boolean(
        reportedMeta && (
          (Number.isInteger(reportedMeta.turnIndex) && Number.isInteger(request.turnIndex)) ||
          (Number.isFinite(reportedMeta.atMs) && Number.isFinite(request.at))
        )
      );
      const reportTurnOk = Number.isInteger(reportedMeta?.turnIndex) && Number.isInteger(request.turnIndex)
        ? reportedMeta.turnIndex > request.turnIndex
        : true;
      const reportTimeOk = Number.isFinite(reportedMeta?.atMs) && Number.isFinite(request.at)
        ? reportedMeta.atMs >= request.at
        : true;
      const allowRunningBecauseReported = Boolean(
        reportedMeta && (reportedMeta.always || (hasReportAnchor && reportTurnOk && reportTimeOk))
      );
      if ((child.isRunning || child.status !== 'CASCADE_RUN_STATUS_IDLE') && !allowRunningBecauseReported) {
        diagnostics.runningCount += 1;
        continue;
      }
      diagnostics.matchedCount += 1;
      matchedRequests.push({ request, receipt, child, childKey });
    }

    const primaryIsGitRepo = Boolean(isGitByRootKey.get(primaryRootKey));
    const memberReceiptOpts = {
      extraRepoRoots,
      committedHeadByRoot
    };
    // 同一子代理多轮请求按其自身回执数组下标顺序隔离，即使两轮请求与回报落在同一秒也绝不串台
    const childReceiptCursor = new Map();

    // 按请求时间顺序汇总每笔有效独立审查的只读证据；无效委托不能提供证据，也不抹掉其他人的有效回报。
    for (let idx = 0; idx < matchedRequests.length; idx += 1) {
      const { request, receipt, child, childKey } = matchedRequests[idx];
      if (!members.has(child)) {
        try { members.set(child, readMember(child, getAntigravityRoot(appDataDir), primaryRoot, memberReceiptOpts)); }
        catch { members.set(child, null); }
      }
      const member = members.get(child);
      if (!member?.descriptor || !member.models.length || member.models.some(m => !m) ||
          (receipt.created && (member.descriptor.role !== request.role || member.descriptor.typeName !== request.type))) {
        diagnostics.unmatchedCount += 1;
        continue;
      }
      if (member.hasMutatingActivity ||
          member.tools.some(name => isWriteToolName(name) || /(?:apply_edits|apply_patch|patch_file|write_to_file|invoke_subagent|run_workflow|^swarm$)/.test(name))) {
        diagnostics.mutatingCount += 1;
        continue;
      }

      let nextSameChildAt = Infinity;
      for (let j = idx + 1; j < matchedRequests.length; j += 1) {
        if (matchedRequests[j].childKey === childKey && matchedRequests[j].request.at >= request.at) {
          nextSameChildAt = matchedRequests[j].request.at;
          break;
        }
      }
      const minCursor = childReceiptCursor.get(childKey) || 0;
      const isReportToParent = (r) => r.passed && r.name === 'send_message' && r.recipient === digest(conversationId);

      // 当同一子代理存在后续轮次时，在 [minCursor, ...] 内取首个不晚于 nextSameChildAt（含同秒）的回报并推进游标，绝不退化到 Infinity 吞并 R2
      let reportIdx = -1;
      if (Number.isFinite(nextSameChildAt)) {
        for (let k = minCursor; k < member.receipts.length; k += 1) {
          const r = member.receipts[k];
          if (r.at >= request.at && r.at <= nextSameChildAt && isReportToParent(r)) {
            reportIdx = k;
            break;
          }
        }
        if (reportIdx < 0) {
          diagnostics.missingReportCount += 1;
          continue;
        }
        childReceiptCursor.set(childKey, reportIdx + 1);
      } else {
        for (let k = member.receipts.length - 1; k >= minCursor; k -= 1) {
          const r = member.receipts[k];
          if (r.at >= request.at && isReportToParent(r)) {
            reportIdx = k;
            break;
          }
        }
        if (reportIdx < 0) {
          diagnostics.missingReportCount += 1;
          continue;
        }
        childReceiptCursor.set(childKey, reportIdx + 1);
      }

      const report = member.receipts[reportIdx];
      // 既取 passed 动作，也取同时间窗内含 partialRange 的 read_file（仅完整送达行，绝不放宽 Swarm 工程终审）
      const windowActions = [];
      for (let k = minCursor; k <= reportIdx; k += 1) {
        const r = member.receipts[k];
        if (r.at >= request.at && (r.passed || r.partialRange || r.spillRead)) windowActions.push(r);
      }

      const fullFiles = new Set();
      const lineRangesByFile = new Map();
      const totalLinesByFile = new Map();
      const partialsByFile = new Map();
      const deletedFiles = new Set();
      const committedShowRangesByFile = new Map();
      const committedShowDeletedFiles = new Set();
      const windowSpills = new Map(); // spillPathKey -> { searchArgs, inlineLines, at, chunks: [] }
      const addRanges = (targetMap, fileKey, ranges) => {
        if (!fileKey || !ranges?.length) return;
        if (!targetMap.has(fileKey)) targetMap.set(fileKey, []);
        targetMap.get(fileKey).push(...ranges);
      };

      for (const r of windowActions) {
        const doneAt = r.completedAt ?? r.at;
        if (!(r.at <= report.at && doneAt <= report.at)) continue;

        if (r.passed && r.batchSpill?.pathKey) {
          windowSpills.set(r.batchSpill.pathKey, {
            searchArgs: r.batchSpill.searchArgs,
            inlineLines: r.batchSpill.inlineLines,
            at: r.at,
            chunks: []
          });
        }
        if (r.spillRead?.pathKey && r.spillRead.chunk) {
          const spillRec = windowSpills.get(r.spillRead.pathKey);
          if (spillRec && r.at >= spillRec.at) {
            spillRec.chunks.push(r.spillRead.chunk);
          }
        }

        if (r.name === 'read_file') {
          const fk = r.rawAbsPath
            ? absPathKey(r.rawAbsPath)
            : (r.path && primaryRoot ? absPathKey(join(primaryRoot, r.path)) : '');
          if (fk) {
            if (r.passed && Array.isArray(r.range)) {
              addRanges(lineRangesByFile, fk, [[r.range[0], r.range[1]]]);
              if (r.range[2] > 0) totalLinesByFile.set(fk, r.range[2]);
            } else if (r.partialRange) {
              if (!partialsByFile.has(fk)) partialsByFile.set(fk, []);
              partialsByFile.get(fk).push(r.partialRange);
            }
          }
        }

        // 真实 git 仓一律按 diffHunks / diffDeleted 逐 hunk 核验（防半暂存无 HEAD diff 绕过）；仅非 git 兼容环境沿用 patches -> fullFiles
        if (r.passed && r.patches?.length && primaryRoot && !primaryIsGitRepo && (!r.cwd || !relative(primaryRoot, resolve(primaryRoot, r.cwd)))) {
          for (const p of r.patches) fullFiles.add(absPathKey(join(primaryRoot, p)));
        }
        if (r.passed && r.diffHunks?.size && primaryRoot && (!r.cwd || !relative(primaryRoot, resolve(primaryRoot, r.cwd)))) {
          for (const [rk, ranges] of r.diffHunks) addRanges(lineRangesByFile, absPathKey(join(primaryRoot, rk)), ranges);
        }
        if (r.passed && r.diffDeleted?.size && primaryRoot && (!r.cwd || !relative(primaryRoot, resolve(primaryRoot, r.cwd)))) {
          for (const rk of r.diffDeleted) deletedFiles.add(absPathKey(join(primaryRoot, rk)));
        }
        if (r.passed && r.batchDiffHunks?.size && primaryRoot) {
          for (const [rk, ranges] of r.batchDiffHunks) addRanges(lineRangesByFile, absPathKey(join(primaryRoot, rk)), ranges);
        }
        if (r.passed && r.batchDiffDeleted?.size && primaryRoot) {
          for (const rk of r.batchDiffDeleted) deletedFiles.add(absPathKey(join(primaryRoot, rk)));
        }
        if (r.passed && r.extraDiffHunks?.size) {
          for (const [ak, ranges] of r.extraDiffHunks) addRanges(lineRangesByFile, ak, ranges);
        }
        if (r.passed && r.extraDiffDeleted?.size) {
          for (const ak of r.extraDiffDeleted) deletedFiles.add(ak);
        }
        if (r.passed && r.extraBatchDiffHunks?.size) {
          for (const [ak, ranges] of r.extraBatchDiffHunks) addRanges(lineRangesByFile, ak, ranges);
        }
        if (r.passed && r.extraBatchDiffDeleted?.size) {
          for (const ak of r.extraBatchDiffDeleted) deletedFiles.add(ak);
        }
        if (r.passed && r.committedShowHunks?.size) {
          for (const [ak, ranges] of r.committedShowHunks) addRanges(committedShowRangesByFile, ak, ranges);
        }
        if (r.passed && r.committedShowDeleted?.size) {
          for (const ak of r.committedShowDeleted) committedShowDeletedFiles.add(ak);
        }
      }

      // 还原审查员在同一审查窗内通过 read_file 实际读回的 fast_batch_search spill 完整 diff 证据
      for (const spillRec of windowSpills.values()) {
        if (!spillRec.chunks.length) continue;
        const reconstructed = reconstructSpillReadText(spillRec.inlineLines, spillRec.chunks);
        if (!reconstructed) continue;
        if (primaryRoot) {
          const parsedPrimary = extractBatchSearchDiffEvidence(spillRec.searchArgs, reconstructed, primaryRoot, local);
          for (const [rk, ranges] of parsedPrimary.hunksByFile) {
            addRanges(lineRangesByFile, absPathKey(join(primaryRoot, rk)), ranges);
          }
          for (const rk of parsedPrimary.deletedFiles) {
            deletedFiles.add(absPathKey(join(primaryRoot, rk)));
          }
        }
        if (Array.isArray(extraRepoRoots) && extraRepoRoots.length > 0) {
          for (const extRoot of extraRepoRoots) {
            if (!extRoot) continue;
            const parsedExt = extractBatchSearchDiffEvidence(spillRec.searchArgs, reconstructed, extRoot, local, { requireExplicitRoot: true });
            for (const [rk, ranges] of parsedExt.hunksByFile) {
              addRanges(lineRangesByFile, absPathKey(join(extRoot, rk)), ranges);
            }
            for (const rk of parsedExt.deletedFiles) {
              deletedFiles.add(absPathKey(join(extRoot, rk)));
            }
          }
        }
        if (committedHeadByRoot instanceof Map && committedHeadByRoot.size > 0) {
          for (const [repoRoot, headSha] of committedHeadByRoot) {
            const requireExplicitRoot = !primaryRootKey || absPathKey(repoRoot) !== primaryRootKey;
            const parsedShow = extractBatchSearchHeadShowEvidence(spillRec.searchArgs, reconstructed, repoRoot, local, headSha, { requireExplicitRoot });
            for (const [rk, ranges] of parsedShow.hunksByFile) {
              addRanges(committedShowRangesByFile, absPathKey(join(repoRoot, rk)), ranges);
            }
            for (const rk of parsedShow.deletedFiles) {
              committedShowDeletedFiles.add(absPathKey(join(repoRoot, rk)));
            }
          }
        }
      }

      for (const [fk, partialList] of partialsByFile) {
        const resolved = resolvePartialReadCoverage(partialList);
        if (resolved.ranges.length) addRanges(lineRangesByFile, fk, resolved.ranges);
        if (resolved.totalLines > 0 && !totalLinesByFile.has(fk)) totalLinesByFile.set(fk, resolved.totalLines);
      }

      for (const [fk, rawRanges] of lineRangesByFile) {
        const merged = mergeLineRanges(rawRanges);
        lineRangesByFile.set(fk, merged);
        const total = totalLinesByFile.get(fk);
        if (total > 0 && merged.length === 1 && merged[0][0] === 1 && merged[0][1] === total) {
          fullFiles.add(fk);
        }
      }

      for (const [fk, rawRanges] of committedShowRangesByFile) {
        committedShowRangesByFile.set(fk, mergeLineRanges(rawRanges));
      }

      diagnostics.validReviewCount += 1;
      reviewRecords.push({
        turnIndex: request.turnIndex,
        fullFiles,
        lineRangesByFile,
        totalLinesByFile,
        deletedFiles,
        committedShowRangesByFile,
        committedShowDeletedFiles
      });
    }

    const missingFiles = [];
    const gaps = [];

    for (const [absKey, meta] of filesByAbsKey) {
      const targetInfo = targetsByAbsKey.get(absKey) || { mode: 'full_file', path: meta.relPath };
      const effectiveReviews = targetInfo.cleanCommitted
        ? reviewRecords.map((rec) => {
            const extraRanges = rec.committedShowRangesByFile.get(absKey);
            const extraDel = rec.committedShowDeletedFiles.has(absKey);
            if (!extraRanges?.length && !extraDel) return rec;
            const nextRanges = new Map(rec.lineRangesByFile);
            if (extraRanges?.length) {
              nextRanges.set(absKey, mergeLineRanges([...(nextRanges.get(absKey) || []), ...extraRanges]));
            }
            const nextDeleted = extraDel ? new Set([...rec.deletedFiles, absKey]) : rec.deletedFiles;
            return { ...rec, lineRangesByFile: nextRanges, deletedFiles: nextDeleted };
          })
        : reviewRecords;

      const check = verifyFileReviewCoverage({
        workspaceRoot: meta.bucketRoot,
        relPath: meta.relPath,
        matchKey: absKey,
        fileWrites: meta.writes,
        exemptPostWrites: exemptByAbsKey.get(absKey) || [],
        targetInfo,
        reviewRecords: effectiveReviews
      });
      if (!check.verified) {
        missingFiles.push(meta.displayPath);
        gaps.push({ path: meta.displayPath, ranges: check.missingRanges || [], mode: check.mode });
      }
    }

    return detailed ? { missingFiles, gaps, diagnostics } : missingFiles;
  } catch { return null; }
}

// 替补只接管已收回的同一切片。查不到宿主成员并不等于成员已退役。
export function confirmRetiredAuthor(bp, slice, replacement, { appDataDir, dataDir }) {
  const agRoot = getAntigravityRoot(appDataDir);
  const rows = readConversationFamilySummaries(bp.activeConversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
  const anchor = rows.find(row => row.conversationId === bp.activeConversationId);
  const roleOf = (row) => {
    const desc = row.parentConversationId ? readSubagentDescriptor(row, agRoot) : null;
    return { desc, roleName: resolveMemberRoleName(row, desc) };
  };
  const old = rows.filter(row => {
    if (row.parentConversationId !== bp.activeConversationId) return false;
    const { desc, roleName } = roleOf(row);
    return !isReadOnlyOrSandboxMember(row, desc) && roleName === slice.owner;
  });
  const replLower = String(replacement || '').trim().toLowerCase();
  const hasReplacementConflict = rows.some(r => {
    if (r.conversationId === bp.activeConversationId) return false;
    const { roleName } = roleOf(r);
    return (!r.killed && roleName.toLowerCase() === replLower) ||
      (r.parentConversationId === old[0]?.conversationId && !r.killed);
  });
  if (!anchor?.projectId || old.length !== 1 || old[0].projectId !== anchor.projectId || !old[0].killed || old[0].notFullyIdle ||
      old[0].status !== 'CASCADE_RUN_STATUS_IDLE' || hasReplacementConflict) return null;
  const snapshot = captureBlueprintSnapshot(bp.workspaceRoot);
  if (!snapshot.ok) return null;
  const limit = loadSettings({ dataDir }).modules.quotaGuard.swarmWorkflow.escalationRetryLimit;
  return { retired: digest(old[0].conversationId), before: snapshot.digest, limit };
}

/**
 * 受控审改转修权核验（v2）：确认原切片写作者已空闲或退役（无在途并发写入），并抓局部快照留痕，
 * 再允许主规划把同一切片的有限写权授予指定修复工程师。
 */
export function confirmSliceWriteHandover(bp, slice, memberName, { appDataDir, dataDir, match } = {}) {
  const family = collectBlueprintFamilyRows(bp, { appDataDir });
  if (!family) return null;
  const agRoot = getAntigravityRoot(appDataDir);
  const rows = family.rows;
  const allowedRoots = new Set([family.root, ...family.previousRoots]);
  const priorNames = new Set([slice.owner]);
  const priorIdentities = new Set();
  for (const att of (bp.runtime?.attempts || [])) {
    if (att?.sliceId === slice.id && ['implement', 'freeze', 'repair'].includes(att.mode)) {
      if (att.memberName) priorNames.add(att.memberName);
      if (att.plannedOwner) priorNames.add(att.plannedOwner);
      if (att.memberIdentity) priorIdentities.add(att.memberIdentity);
    }
  }
  const priorLower = new Set([...priorNames].map(n => String(n || '').toLowerCase()));
  const rowMeta = new Map();
  for (const row of rows) {
    const desc = row.parentConversationId ? readSubagentDescriptor(row, agRoot) : null;
    rowMeta.set(row.conversationId, {
      desc,
      roleName: resolveMemberRoleName(row, desc),
      isReadOnly: isReadOnlyOrSandboxMember(row, desc)
    });
  }
  const previousRows = rows.filter(row => {
    if (!allowedRoots.has(row.parentConversationId)) return false;
    const meta = rowMeta.get(row.conversationId);
    if (meta?.isReadOnly) return false;
    const rowHash = digest(row.conversationId);
    return priorIdentities.has(rowHash) || priorLower.has(String(meta?.roleName || '').toLowerCase());
  });
  if (!previousRows.length) return null;
  // 原写作者及其嵌套助手必须已空闲（无在途写竞争），严禁双写
  for (const prev of previousRows) {
    if (prev.notFullyIdle || prev.status !== 'CASCADE_RUN_STATUS_IDLE') return null;
    if (rows.some(r => r.parentConversationId === prev.conversationId && !r.killed && r.status !== 'CASCADE_RUN_STATUS_IDLE')) return null;
  }
  const targetLower = String(memberName || '').trim().toLowerCase();
  // 仅检查未退役（!killed）的同名活跃/空闲目标成员；已退役同名旧成员已纳入 previousIdentities 防自审，不阻断同名新派
  const targetRows = rows.filter(row => {
    if (row.parentConversationId !== family.root || row.killed) return false;
    const meta = rowMeta.get(row.conversationId);
    return String(meta?.roleName || '').toLowerCase() === targetLower;
  });
  // 若目标修复者是既有成员，需处于空闲态且无冲突子代理；若将新派，允许尚未创建
  if (targetRows.some(r => r.notFullyIdle || r.status !== 'CASCADE_RUN_STATUS_IDLE')) return null;
  // 既有成员重名冲突（多个未退役同名成员）时按 Fail-Closed 拒绝模糊复用
  if (targetRows.length > 1) return null;

  const snapshot = captureScopedBlueprintSnapshot(bp.workspaceRoot, {
    scopes: slice.writeScopes,
    inputs: slice.inputs || [],
    approvalHash: bp.approvalHash || '',
    match
  });
  if (!snapshot.ok) return null;
  const limit = loadSettings({ dataDir }).modules.quotaGuard.swarmWorkflow.escalationRetryLimit;
  return {
    previousIdentities: previousRows.map(r => digest(r.conversationId)),
    targetIdentity: targetRows.length === 1 ? digest(targetRows[0].conversationId) : '',
    before: snapshot.scopedDigest,
    limit
  };
}

const MAX_DISPATCH_MATCH_WINDOW_MS = 300_000;

/**
 * 仅从宿主数据库与根会话完整转录核实单条未确认派工的唯一成员身份，供 advance in_review 在交回前自动补确认。
 */
export function resolveAttemptHostIdentity(bp, att, { appDataDir, now = Date.now() } = {}) {
  if (!bp?.activeConversationId || !att?.memberName || !att?.requestedAt || !isSafeConversationId(bp.activeConversationId)) {
    return { ok: false, ambiguous: false };
  }
  if (att.generation && bp.runtime?.generation && att.generation !== bp.runtime.generation) {
    return { ok: false, ambiguous: true, reason: `切片 ${att.sliceId} 尝试世代与当前蓝图世代不符` };
  }
  let sawLiveHostWorker = false;
  try {
    const agRoot = getAntigravityRoot(appDataDir);
    if (!requirePlainPath(join(agRoot, 'conversation_summaries.db'), { optional: true })) {
      return { ok: false, ambiguous: false };
    }
    const rootId = att.rootConversationId || bp.activeConversationId;
    if (!isSafeConversationId(rootId)) return { ok: false, ambiguous: false };
    const family = readConversationFamilySummaries(rootId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 });
    const anchor = family.find(r => r.conversationId === rootId);
    if (!anchor || anchor.parentConversationId || !anchor.projectId) {
      return { ok: false, ambiguous: false };
    }
    const wsMatches = (anchor.workspaceUris || []).length === 0 || (anchor.workspaceUris || []).some(uri => {
      try { return !relative(resolve(bp.workspaceRoot), fileURLToPath(uri)); } catch { return false; }
    });
    if (!wsMatches) return { ok: false, ambiguous: false };

    const descriptorById = new Map();
    const candidates = [];
    for (const row of family) {
      if (row.parentConversationId !== rootId || row.isForked || row.projectId !== anchor.projectId) continue;
      if (!isSafeConversationId(row.conversationId)) continue;
      let desc = null;
      try { desc = readDescriptor(row, agRoot); } catch { /* ignore */ }
      const roleName = resolveMemberRoleName(row, desc);
      if (roleName !== att.memberName) continue;
      descriptorById.set(row.conversationId, desc);
      candidates.push(row);
      if (!row.killed && (
        (desc?.typeName === 'worker' && desc.role === `Swarm Worker (${att.memberName})`) ||
        (desc?.role === att.memberName && !isReadOnlyOrSandboxMember(row, desc))
      )) {
        sawLiveHostWorker = true;
      }
    }

    const rootLogsDir = join(agRoot, 'brain', rootId, '.system_generated', 'logs');
    let rootLogFile = '';
    for (const fname of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const cand = join(rootLogsDir, fname);
      if (requirePlainPath(cand, { optional: true })) { rootLogFile = cand; break; }
    }
    if (!rootLogFile || statSync(rootLogFile).size > 32 * 1024 * 1024) {
      return sawLiveHostWorker
        ? { ok: false, ambiguous: true, reason: `切片 ${att.sliceId} 成员 ${displayName(att.memberName)} 根会话转录缺失或超限，无法自动核实身份` }
        : { ok: false, ambiguous: false };
    }

    const rawLines = readFileSync(rootLogFile, 'utf8').split(/\r?\n/);
    const entries = [];
    let hadMalformedNonTail = false;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // 仅忽略文件尾未落完半行；中间坏行记为受损
        if (i < rawLines.length - 1) hadMalformedNonTail = true;
      }
    }
    const receipts = collectBlueprintReceipts(entries, bp.workspaceRoot, { memberDir: join(agRoot, 'brain', rootId, '.system_generated') });
    const swarms = receipts.filter(r => r.passed && r.swarm)
      .map(r => ({ ...r.swarm, at: r.at, end: r.completedAt, endTruncatedToSecond: Boolean(r.completedAtTruncatedToSecond) }));
    const created = receipts.filter(r => r.name === 'invoke_subagent' && r.passed && r.created)
      .map(r => ({ ...r.created, at: r.at, end: r.completedAt, endTruncatedToSecond: Boolean(r.completedAtTruncatedToSecond) }));
    const reqKey = toolCallKey(att.requestId);
    const inWindow = (c) => {
      const endBound = c.endTruncatedToSecond ? c.end + 999 : c.end;
      return (!c.request || c.request === reqKey) &&
        c.at <= att.requestedAt &&
        endBound >= att.requestedAt &&
        att.requestedAt - c.at <= MAX_DISPATCH_MATCH_WINDOW_MS;
    };

    const matches = [];
    for (const row of candidates) {
      if (!isSafeConversationId(row.conversationId)) continue;
      const rowId = digest(row.conversationId);
      const desc = descriptorById.get(row.conversationId) || null;
      const swarmHits = swarms.filter(c => c.id === rowId && c.name === att.memberName && inWindow(c));
      if (swarmHits.length === 1) {
        matches.push({ rowId, end: swarmHits[0].end });
        continue;
      }
      const subHits = created.filter(c =>
        c.id === rowId && c.role === att.memberName &&
        !READ_ONLY_OR_SANDBOX_SUBAGENTS.has(c.typeName) &&
        inWindow(c)
      );
      if (subHits.length === 1 && (!desc || (desc.role === att.memberName && desc.typeName === subHits[0].typeName))) {
        matches.push({ rowId, end: subHits[0].end });
      }
    }
    const windowSwarmHits = swarms.filter(c => c.name === att.memberName && inWindow(c));
    const windowSubHits = created.filter(c => c.role === att.memberName && !READ_ONLY_OR_SANDBOX_SUBAGENTS.has(c.typeName) && inWindow(c));
    const totalWindowHits = windowSwarmHits.length + windowSubHits.length;
    if (matches.length === 1 && totalWindowHits === 1) {
      const confirmedAt = Math.max(att.requestedAt, Number.isFinite(matches[0].end) ? matches[0].end : now);
      return { ok: true, memberIdentity: matches[0].rowId, confirmedAt };
    }
    if (matches.length > 1 || totalWindowHits > 1 || sawLiveHostWorker || totalWindowHits > 0 || (hadMalformedNonTail && candidates.some(r => !r.killed))) {
      return {
        ok: false,
        ambiguous: true,
        reason: (matches.length > 1 || totalWindowHits > 1)
          ? `切片 ${att.sliceId} 成员 ${displayName(att.memberName)} 匹配到多个宿主派工回执（${Math.max(matches.length, totalWindowHits)}）`
          : `切片 ${att.sliceId} 成员 ${displayName(att.memberName)} 存在未确认的宿主派工，但无法唯一匹配创建回执与成员身份`
      };
    }
    return { ok: false, ambiguous: false };
  } catch {
    return sawLiveHostWorker
      ? { ok: false, ambiguous: true, reason: `读取切片 ${att.sliceId} 宿主派工转录失败，请先核实后确认` }
      : { ok: false, ambiguous: false };
  }
}

/**
 * 核查蓝图原根会话及其全部非系统子成员是否已空闲或退役，供跨会话安全废弃孤儿硬停蓝图前做防并发核验（DB 缺失或不可读一律 Fail-Closed）。
 */
export function inspectBlueprintRootIdle(bp, { appDataDir } = {}) {
  if (!bp?.activeConversationId || !isSafeConversationId(bp.activeConversationId)) {
    return { ok: false, checked: false, activeMembers: [] };
  }
  try {
    const agRoot = getAntigravityRoot(appDataDir);
    if (!requirePlainPath(join(agRoot, 'conversation_summaries.db'), { optional: true })) {
      return { ok: false, checked: false, activeMembers: [] };
    }
    const rows = readConversationFamilySummaries(bp.activeConversationId, {
      appDataDir,
      maxAncestorHops: 0,
      maxDescendantDepth: 32
    });
    if (!rows.some(row => row.conversationId === bp.activeConversationId)) {
      return { ok: false, checked: false, activeMembers: [] };
    }
    const activeMembers = rows
      .filter(row => !row.killed && !isSwarmSystemRoleName(row.agentName) && (row.isRunning || row.notFullyIdle))
      .map(row => row.conversationId === bp.activeConversationId ? 'root' : displayName(row.agentName || row.conversationId));
    return { ok: activeMembers.length === 0, checked: true, activeMembers };
  } catch {
    return { ok: false, checked: false, activeMembers: [] };
  }
}

/**
 * 核查孤儿在途切片在宿主数据库中确实从未创建过对应成员（DB 缺失/伴随文件异常/工作区或前棒不可核/子代理描述符受损/存在同名成员一律 Fail-Closed）。
 */
export function inspectOrphanSliceUnclaimed(bp, slice, { appDataDir } = {}) {
  if (!bp?.activeConversationId || !isSafeConversationId(bp.activeConversationId)) {
    return { ok: false, checked: false, reason: '蓝图缺少合法根会话标识，无法核实宿主成员状态。' };
  }
  const workspaceRoot = String(bp.workspaceRoot || '').trim();
  if (!workspaceRoot || !isAbsolute(resolve(workspaceRoot))) {
    return { ok: false, checked: false, reason: '蓝图缺少合法工作区路径，无法核实宿主成员状态。' };
  }
  const ownerNames = new Set(
    [slice?.owner, slice?.transfer?.from]
      .map(name => String(name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const att of (bp.runtime?.attempts || [])) {
    if (att?.sliceId === slice?.id && ['implement', 'freeze', 'repair'].includes(att.mode)) {
      for (const candidate of [att.memberName, att.plannedOwner]) {
        const clean = String(candidate || '').trim().toLowerCase();
        if (clean) ownerNames.add(clean);
      }
    }
  }
  if (ownerNames.size === 0) {
    return { ok: false, checked: false, reason: '切片缺少合法负责人名称，无法核实宿主成员状态。' };
  }
  try {
    const agRoot = getAntigravityRoot(appDataDir);
    if (!checkDatabasePaths(join(agRoot, 'conversation_summaries.db'), { optional: true })) {
      return { ok: false, checked: false, reason: '宿主会话数据库不可读，无法核实该切片是否确实未创建成员。' };
    }
    const rootId = bp.activeConversationId;
    const rawPrevRoots = Array.isArray(bp.runtime?.previousRoots) ? bp.runtime.previousRoots : [];
    if (rawPrevRoots.some(id => !isSafeConversationId(id))) {
      return { ok: false, checked: false, reason: '蓝图历史根会话标识异常，拒绝回退孤儿在途状态。' };
    }
    const rootIds = [...new Set([rootId, ...rawPrevRoots])];
    const byId = new Map();
    let anchor = null;
    for (const rid of rootIds) {
      const rows = readConversationFamilySummaries(rid, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
      for (const row of rows) {
        if (!byId.has(row.conversationId)) byId.set(row.conversationId, row);
        if (row.conversationId === rootId) anchor = row;
      }
    }
    if (!anchor || anchor.parentConversationId || !anchor.projectId) {
      return { ok: false, checked: false, reason: '宿主会话数据库中未找到当前蓝图根会话记录，拒绝回退孤儿在途状态。' };
    }
    if (rootIds.some(rid => !byId.has(rid))) {
      return { ok: false, checked: false, reason: '宿主会话数据库缺少历史根会话记录，无法完整核实前棒成员，拒绝回退孤儿在途状态。' };
    }
    const resolvedWs = resolve(workspaceRoot);
    const anchorUris = Array.isArray(anchor.workspaceUris) ? anchor.workspaceUris : [];
    const wsMatches = anchorUris.length > 0 && anchorUris.some(uri => {
      try { return !relative(resolvedWs, fileURLToPath(uri)); } catch { return false; }
    });
    if (!wsMatches) {
      return { ok: false, checked: false, reason: '当前根会话工作区与蓝图不匹配或缺失工作区记录，拒绝回退孤儿在途状态。' };
    }
    const allRows = [...byId.values()];
    if (allRows.some(row => !row.projectId || row.projectId !== anchor.projectId)) {
      return { ok: false, checked: false, reason: '宿主家族存在项目归属不一致记录，已按 Fail-Closed 拒绝回退。' };
    }
    const rootSet = new Set(rootIds);
    const matchedLabels = [];
    for (const row of allRows) {
      if (rootSet.has(row.conversationId)) continue;
      if (!isSafeConversationId(row.conversationId)) {
        return { ok: false, checked: false, reason: '宿主家族存在非法子会话标识，已按 Fail-Closed 拒绝回退。' };
      }
      if (row.parentConversationId && !/^[\w-]+$/.test(row.parentConversationId)) {
        return { ok: false, checked: false, reason: '宿主家族存在无法读取子代理描述符的父会话标识，已按 Fail-Closed 拒绝回退。' };
      }
      const name = String(row.agentName || '').trim().toLowerCase();
      // 同步检查 invoke_subagent 创建的 subagentDescriptor.role（其 DB agentName 通常为 typeName 如 self）
      const desc = row.parentConversationId ? readDescriptor(row, agRoot) : null;
      const descRoleRaw = String(desc?.role || '').trim();
      const descRole = descRoleRaw.toLowerCase();
      const swarmRoleMatch = /^swarm worker\s*\((.+)\)$/i.exec(descRole);
      const swarmRoleName = swarmRoleMatch ? swarmRoleMatch[1].trim() : '';
      if (ownerNames.has(name) || (descRole && ownerNames.has(descRole)) || (swarmRoleName && ownerNames.has(swarmRoleName))) {
        matchedLabels.push(displayName(descRoleRaw || row.agentName || row.conversationId));
      }
    }
    if (matchedLabels.length > 0) {
      const names = [...new Set(matchedLabels)].join('、');
      return {
        ok: false,
        checked: true,
        reason: `宿主会话库已存在成员 ${names}，不能按无派工孤儿切片直接回退，请核查成员与工作树后再处理。`
      };
    }
    return { ok: true, checked: true };
  } catch {
    return { ok: false, checked: false, reason: '核实宿主成员状态时发生异常，已按 Fail-Closed 拒绝回退。' };
  }
}

// 保留成员的真实模型。只有同一父会话的唯一成功创建回执可以证明请求档位。
export function verifiedMemberModel(member, members, roles) {
  if (member.models.length !== 1) return '';
  const actual = member.models[0];
  const gateway = gatewayForRoles(roles);
  if (!gateway) return actual || '';
  if (!member.parent || !cleanId(actual)) return '';
  const parent = members.find(m => m.id === digest(member.parent));
  const matches = (parent?.receipts || []).filter(r => r.passed).map(r => r.created || r.swarm).filter(c => c?.id === member.id);
  if (matches.length !== 1) return '';
  const c = matches[0];
  if (!gatewayTiers.includes(c.tier)) return '';
  if (c.name) {
    if (member.name !== c.name || (member.descriptor && (member.descriptor.typeName !== 'worker' || member.descriptor.role !== `Swarm Worker (${c.name})`))) return '';
  } else if (member.descriptor?.role !== c.role || member.descriptor?.typeName !== c.typeName || member.name !== c.typeName) return '';
  const ids = gateway.tiers[c.tier];
  // 只认完整 ID。未映射、候选不唯一或仅强度不同，均不能证明选中的模型实际执行过。
  return ids?.length === 1 && ids[0] === actual ? c.tier : '';
}

function resolveMemberIdentityMatcher(members, root, previousRoots = []) {
  const allowedRoots = new Set([root, ...(Array.isArray(previousRoots) ? previousRoots : [])].filter(Boolean));
  const allowedRootHashes = new Set([...allowedRoots].map(r => digest(r)));
  const coordinator = members.find(m => m.id === digest(root));
  const allCoordinators = members.filter(m => allowedRootHashes.has(m.id));
  const created = allCoordinators.flatMap(c =>
    (c?.receipts || []).filter(r => r.name === 'invoke_subagent' && r.passed && r.created).map(r => r.created)
  );
  const swarms = allCoordinators.flatMap(c => (c.receipts || []).filter(r => r.passed && r.swarm)
    .map(r => ({ ...r.swarm, root: c.id, at: r.at, end: r.completedAt })));
  const owns = (member, owner, attempts = []) => {
    if (!allowedRoots.has(member.parent)) return false;
    const matches = created.filter(c => c.id === member.id);
    const bound = attempts.filter(a => a.memberName === owner && a.memberIdentity && a.status !== 'aborted');
    if (bound.length && !bound.some(a => a.memberIdentity === member.id && (!a.rootConversationId || a.rootConversationId === member.parent))) return false;
    const added = swarms.filter(c => c.id === member.id);
    if (added.length || member.descriptor?.typeName === 'worker' && /^Swarm Worker\s*\(/.test(member.descriptor.role)) {
      if (matches.length || added.length !== 1 || member.name !== owner) return false;
      const c = added[0];
      if (c.name !== owner || c.root !== digest(member.parent) || (member.descriptor &&
          (member.descriptor.typeName !== 'worker' || member.descriptor.role !== `Swarm Worker (${owner})`))) return false;
      // AG 可能只给 Hook 请求号而不写入 transcript。无号时仍须同根、同名、同会话、同一派工时间窗。
      const grants = bound.filter(a => {
        if (!['implement','freeze','repair'].includes(a.mode) || !['confirmed','handed_back','retired'].includes(a.status) ||
            a.memberIdentity !== member.id || a.memberName !== owner || a.rootConversationId !== member.parent ||
            !a.requestedAt || !a.confirmedAt || a.confirmedAt < a.requestedAt) return false;
        // 已在本根创建的成员经 grant-repair 原地授修，不要求第二次创建。
        if (a.mode === 'repair' && a.attemptId && a.requestId === a.attemptId && a.snapshotBefore) return c.end <= a.requestedAt + 999;
        return (!c.request || c.request === toolCallKey(a.requestId)) && c.at <= a.requestedAt &&
          c.end + 999 >= a.requestedAt && c.end <= a.confirmedAt + 999;
      });
      // transcript 只精确到秒。成员不能借早期创建或后续授修为授权窗口外的写入背书。
      return grants.length > 0 && member.receipts.filter(isWriteReceipt).every(r => grants.some(a =>
        r.at + 999 >= a.requestedAt && (!a.endedAt || (r.completedAt ?? r.at) <= a.endedAt + 999)));
    }
    if (!member.descriptor) return String(member.name || '').toLowerCase() === String(owner || '').toLowerCase() && !matches.length;
    if (matches.length !== 1 || READ_ONLY_OR_SANDBOX_SUBAGENTS.has(matches[0].typeName)) return false;
    return matches[0].role === owner && member.descriptor.role === owner &&
      member.descriptor.typeName === matches[0].typeName && member.name === matches[0].typeName;
  };
  return { coordinator, allCoordinators, allowedRoots, allowedRootHashes, created, owns };
}

function resolveSliceReviewPolicy(bp, phase, slice, roles) {
  const core = String(roles?.codeReviewer || '').trim().toLowerCase();
  const light = String(roles?.lightReviewer || '').trim().toLowerCase();
  const strategy = phase?.stages?.review?.strategy || 'single';
  const isFinalOnlyFreeze = getBlueprintReviewScope(bp) === 'final_only' && slice?.kind === 'freeze' && !slice?.requireFinalAudit;
  const isMulti = !isFinalOnlyFreeze && ['dual', 'orthogonal'].includes(strategy);
  const isL1 = slice?.tier === 'L1';
  const allowed = new Set();
  if (core) allowed.add(core);
  // L2 切片初审可直接由 lightReviewer 承接；L1 切片仅在双审/正交审查时允许 lightReviewer 担任第二异构视角，
  // 且全部 L1 目标文件仍强制由 codeReviewer 完整覆盖，终审 100% 锁定 codeReviewer。
  if (light && (!isL1 || isMulti)) allowed.add(light);
  return {
    allowedReviewModels: allowed,
    requireCoreCoverage: isL1,
    count: isMulti ? 2 : 1
  };
}

function resolvePhaseReviewPolicy(phase, roles) {
  const core = String(roles?.codeReviewer || '').trim().toLowerCase();
  const light = String(roles?.lightReviewer || '').trim().toLowerCase();
  const strategy = phase?.stages?.review?.strategy || 'single';
  const isMulti = ['dual', 'orthogonal'].includes(strategy);
  const allowed = new Set();
  if (core) allowed.add(core);
  if (light && isMulti) allowed.add(light);
  return {
    allowedReviewModels: allowed,
    requireCoreCoverage: true,
    count: isMulti ? 2 : 1
  };
}

// 收集某位发表非 PASS 结论的审查员在结论前触及的目标范围文件（含完整/部分 read_file、删除补丁、diff hunk 与只读切片操作），
// 且仅与本切片目标集合求交；若交集为空说明该 FAIL 未定位到具体目标文件（或仅读了无关文档），按全局无定向 FAIL 处理。
function failTouchedTargetFiles(receipts, reportAt, targetKeySet) {
  const touched = new Set();
  const addIfTarget = (rawPath) => {
    if (!rawPath || typeof rawPath !== 'string') return;
    const key = normPathKey(rawPath);
    if (targetKeySet.has(key)) touched.add(key);
  };
  for (const r of (receipts || [])) {
    if (!(r.at <= reportAt && (r.completedAt ?? r.at) <= reportAt)) continue;
    if (r.name === 'read_file' && r.path) addIfTarget(r.path);
    if (Array.isArray(r.patches)) {
      for (const p of r.patches) addIfTarget(p);
    }
    if (r.diffHunks instanceof Map) {
      for (const p of r.diffHunks.keys()) addIfTarget(p);
    }
    if (r.batchDiffHunks instanceof Map) {
      for (const p of r.batchDiffHunks.keys()) addIfTarget(p);
    }
    if (r.diffDeleted instanceof Set) {
      for (const p of r.diffDeleted) addIfTarget(p);
    }
    if (r.batchDiffDeleted instanceof Set) {
      for (const p of r.batchDiffDeleted) addIfTarget(p);
    }
    if (Array.isArray(r.operations)) {
      for (const op of r.operations) {
        if (op?.path) addIfTarget(op.path);
      }
    }
  }
  return [...touched];
}

function matchesReviewDigestHeader(reportText, digestId) {
  if (typeof reportText !== 'string' || !digestId) return false;
  const firstLine = reportText.split(/\r?\n/, 1)[0] || '';
  const m = /^TG-REVIEW\s+([^\s]+)(?:$|\s)/.exec(firstLine);
  return Boolean(m && m[1] === digestId);
}

/**
 * 将独立审查员的 TG-REVIEW 汇报回执解析为对齐 repair-convergence-v1 的结构化审查观测（契约 evidence-signals-v1）。
 */
export function buildReviewObservationFromReceipt(
  receipt,
  { expectedDigestId = '', reviewerIdentity = '', reviewerName = '', touchedFiles = [] } = {}
) {
  const reportText = typeof receipt?.report === 'string' ? receipt.report : '';
  const parsed = parseReviewVerdict(reportText, expectedDigestId);
  const status = parsed.isCleanPass ? 'pass' : (parsed.status === 'fail' ? 'fail' : 'invalid');
  const protocolViolation = status === 'invalid' || (status === 'fail' && !parsed.countsKnown && !parsed.hasBody);
  const cleanTouched = Array.isArray(touchedFiles)
    ? [...new Set(touchedFiles.map(f => String(f || '').trim().replace(/\\/g, '/')).filter(Boolean))].sort()
    : [];
  return {
    status,
    isCleanPass: parsed.isCleanPass,
    critical: parsed.critical,
    major: parsed.major,
    minor: parsed.minor,
    countsKnown: parsed.countsKnown,
    protocolViolation,
    summaryLine: parsed.summaryLine || '',
    reviewerIdentity: String(reviewerIdentity || ''),
    reviewerName: reviewerName ? displayName(reviewerName) : '',
    digestId: parsed.digestId || String(expectedDigestId || ''),
    touchedFilesDigest: cleanTouched.length ? digest(cleanTouched) : '',
    at: Number.isFinite(receipt?.at) ? receipt.at : 0
  };
}

/**
 * 从审查观测列表中筛选代表性最新观测：存在非通过（fail/invalid）时优先取最新非通过项（避免并发正交双审中晚到的 PASS 覆盖触发返修的 FAIL）。
 */
export function selectLatestReviewObservation(observations = []) {
  if (!Array.isArray(observations) || !observations.length) return null;
  const ordered = [...observations].sort((a, b) => Number(a?.at || 0) - Number(b?.at || 0));
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    if (ordered[i] && ordered[i].status !== 'pass') return ordered[i];
  }
  return ordered[ordered.length - 1] || null;
}

function collectVerifiedReviewReports({ members, root, allowedRoots, allowedRootHashes, checkpoint, digestId, changedSet, disallowedIds, disallowedNames, roles, snapshot, workspaceRoot, allowedReviewModels = null, allowPartialPass = false }) {
  const rootSet = allowedRoots || new Set([root]);
  const rootHashSet = allowedRootHashes || new Set([digest(root)]);
  const changedKeySet = new Set([...changedSet].map(normPathKey));
  const deleted = new Set((snapshot.deletedFiles || []).map(normPathKey));
  const coreModel = String(roles?.codeReviewer || '').trim().toLowerCase();
  const lightModel = String(roles?.lightReviewer || '').trim().toLowerCase();
  const allowedModelSet = allowedReviewModels instanceof Set && allowedReviewModels.size
    ? new Set([...allowedReviewModels].map(x => String(x || '').trim().toLowerCase()).filter(Boolean))
    : new Set(coreModel ? [coreModel] : []);
  const reports = [], excluded = [], gaps = [], reviewObservations = [];
  const failedFileKeys = new Set();
  let untargetedFail = false;

  if (allowPartialPass) {
    // 部分通过采集（供未验收分片账本使用）：凡任何独立成员在同一快照上发表了非 PASS 结论，
    // 其触及的目标范围文件（含完整/部分读回与删除补丁）一律视为受损不得入账；若无具体目标文件归属（含仅读无关文档）则整轮不可入账。
    for (const m of members) {
      const mRole = resolveMemberRoleName(m);
      if (rootHashSet.has(m.id) || !rootSet.has(m.parent) || !m.idle) continue;
      if (disallowedIds.has(m.id) || disallowedNames.has(mRole.toLowerCase()) || disallowedNames.has(String(m.name || '').toLowerCase())) continue;
      const current = (m.receipts || []).filter(r => r.at >= checkpoint.at && r.passed);
      const verdicts = current.filter(r => isVerdictReceipt(r, rootHashSet) && matchesReviewDigestHeader(r.report, digestId));
      if (!verdicts.length) continue;
      const hasFail = verdicts.some(r => !parseReviewVerdict(r.report, digestId).isCleanPass);
      if (!hasFail) continue;
      const failReport = verdicts.at(-1);
      const touched = failTouchedTargetFiles(current, failReport.at, changedKeySet);
      if (!touched.length) {
        untargetedFail = true;
        break;
      }
      for (const p of touched) failedFileKeys.add(p);
    }
    if (untargetedFail) {
      return { reports: [], excluded, gaps, untargetedFail: true, failedFileKeys, reviewObservations: [], latestReviewObservation: null };
    }
  }

  let hasNonCleanVerdict = false;
  for (const m of members) {
    const mRole = resolveMemberRoleName(m);
    if (rootHashSet.has(m.id) || !rootSet.has(m.parent) || !m.idle) continue;
    if (disallowedIds.has(m.id) || disallowedNames.has(mRole.toLowerCase()) || disallowedNames.has(String(m.name || '').toLowerCase())) continue;
    const current = (m.receipts || []).filter(r => r.at >= checkpoint.at && r.passed);
    const verdicts = current.filter(r => isVerdictReceipt(r, rootHashSet) && matchesReviewDigestHeader(r.report, digestId));
    // 仅对当前快照（digestId）实际发表过审查结论的成员执行只读与模型核验，避免跨切片受控转修过的旧 reviewer-N 污染无关切片
    if (!verdicts.length) continue;
    if (m.models.length !== 1) continue;
    const memberModel = verifiedMemberModel(m, members, roles).trim().toLowerCase();
    const isFinalMember = /^final-\d+$/.test(mRole) || verdicts.some(r => /^TG-FINAL(?:\r?\n|$)/m.test(r.report));
    if (isFinalMember) {
      if (!coreModel || memberModel !== coreModel) continue;
    } else if (!allowedModelSet.has(memberModel)) {
      continue;
    }

    let memberHasNonClean = false;
    for (const v of verdicts) {
      const touched = failTouchedTargetFiles(current, v.at, changedKeySet);
      const obs = buildReviewObservationFromReceipt(v, {
        expectedDigestId: digestId,
        reviewerIdentity: m.id,
        reviewerName: mRole,
        touchedFiles: touched
      });
      reviewObservations.push(obs);
      if (!obs.isCleanPass) memberHasNonClean = true;
    }

    if (memberHasNonClean) {
      if (allowPartialPass) continue;
      hasNonCleanVerdict = true;
      continue;
    }
    if (hasNonCleanVerdict && !allowPartialPass) continue;

    const report = verdicts.at(-1);
    if (!report) continue;
    const paths = reviewedFiles(current, report.at).filter(path => !deleted.has(path));
    for (const r of current) {
      // 删除补丁仅证明已删除文件，绝不允许用 git diff 替代现存修改文件的 read_file 全文读回。
      if (r.reviewRead && r.patches?.length && (r.completedAt ?? r.at) <= report.at) {
        paths.push(...r.patches.map(normPathKey).filter(pk => deleted.has(pk)));
      }
    }
    // 不合规的 PASS 不算证据。只能由此后新建的独立成员重新覆盖，不能抹去同版 FAIL。
    const readback = reviewReadbacks(m, checkpoint, report, workspaceRoot, changedKeySet, deleted, normPathKey, snapshot.baseHead);
    paths.push(...readback.paths);
    gaps.push(...readback.gaps.map(gap => `${displayName(mRole)}：${gap}`));
    const unsafe = unverifiedReviewTools(m, readback.verified, changedKeySet, deleted);
    if (unsafe.length || !paths.some(path => changedKeySet.has(path))) {
      const uncovered = [...changedSet].filter(path => !paths.includes(normPathKey(path)));
      const reason = unsafe.length ? `使用了非只读或未核实工具 ${unsafe.map(displayName).join('、')}` : '未完整读回变更';
      const names = uncovered.length ? `（${uncovered.slice(0, 5).map(displayName).join('、')}${uncovered.length > 5 ? '等' : ''}）` : '';
      excluded.push({ at: report.at, hasUnsafeTool: unsafe.length > 0, message: `${displayName(mRole)} 的通过结论不采信：${reason}；未核实读回 ${uncovered.length} 项${names}，请新派独立复核` });
      continue;
    }
    const cleanPaths = allowPartialPass
      ? [...new Set(paths)].filter(p => !failedFileKeys.has(p))
      : [...new Set(paths)];
    if (!cleanPaths.length) continue;
    const boardHistoryRead = (m.receipts || []).some(
      r => r.name === 'read_board' && (Number.isFinite(r.readBoardSince) || r.readBoardChannel === '*')
    );
    reports.push({
      id: m.id,
      name: mRole,
      model: m.models[0],
      isCoreReviewer: Boolean(coreModel && memberModel === coreModel),
      isLightReviewer: Boolean(lightModel && memberModel === lightModel && memberModel !== coreModel),
      final: /^final-\d+$/.test(mRole) || /^TG-FINAL(?:\r?\n|$)/m.test(report.report),
      first: m.first,
      at: report.at,
      paths: cleanPaths,
      boardHistoryRead,
      independenceLevel: 'new_member_independent_review'
    });
  }

  reviewObservations.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
  const latestReviewObservation = selectLatestReviewObservation(reviewObservations);
  if (hasNonCleanVerdict && !allowPartialPass) {
    return {
      reports: [],
      excluded,
      gaps,
      error: '独立审查尚未清零，请修复缺陷并在新快照由全新独立成员复核',
      reviewObservations,
      latestReviewObservation
    };
  }

  // 仅当存在可能污染工作树的非只读/未核实工具违规时，才对早于该违规启动的同轮报告执行污染隔离；
  // 单纯的只读覆盖缺口不连坐抹杀同批并行已完成且完全合规的其他分片审查员。
  const lastUnsafeExcluded = Math.max(0, ...excluded.filter(x => x.hasUnsafeTool).map(x => x.at));
  return {
    reports: lastUnsafeExcluded > 0 ? reports.filter(r => r.first > lastUnsafeExcluded) : reports,
    excluded,
    gaps,
    reviewObservations,
    latestReviewObservation,
    ...(allowPartialPass ? { untargetedFail, failedFileKeys } : {})
  };
}

// 先按发起时刻选最后一次尝试，再查唯一终态，避免迟到的后台成功盖过新失败。
function latestVerification(receipts, cmd, checkpoint) {
  const matches = receipts.filter(r => r.name === 'run_command' && r.command === cmd && r.at >= checkpoint.at);
  const latest = matches.reduce((at, r) => Math.max(at, r.at), 0);
  const last = matches.filter(r => r.at === latest);
  const terminal = last.filter(r => !r.started);
  if (terminal.length !== 1 || last.length > 2 || (last.length === 2 && (!terminal[0].taskId ||
      last.some(r => r.started && r.taskId && r.taskId !== terminal[0].taskId)))) return null;
  return terminal[0];
}

// 旧回执必须来自当前或历史持棒根。每次按真实记录重放最后一次尝试，不允许成功缓存盖过失败或在途任务。
function verificationContext(bp, members, roles, stored, options, commands) {
  const rules = new Map(), reusable = new Map(), issued = new Map();
  const context = { rules, reusable, issued };
  if (!bp.verification?.length || bp.version !== 3) return context;
  const roots = new Set([bp.activeConversationId, ...bp.runtime.previousRoots].map(digest));
  const coordinators = members.filter(m => roots.has(m.id));
  for (const rule of bp.verification) {
    const cmd = rule.command;
    if (!commands.includes(cmd)) continue;
    rules.set(cmd, rule);
    const stamp = verificationRuleStamp(bp, rule, roles, { match: options.match });
    const storedRuleStamp = stored.verificationStamps?.[cmd] ?? stored.verificationStamp;
    if (!stamp || stamp !== storedRuleStamp) continue;
    const from = { at: bp.createdAt };
    const attempts = coordinators.flatMap(m => verificationReceipts(m, new Set([cmd]), from)
      .filter(r => r.command === cmd).map(r => ({ ...r, rootHash: m.id })));
    const last = latestVerification(attempts, cmd, from);
    if (!qualifies(rule, last, bp.workspaceRoot) || !(last.completedAt <= options.now)) continue;
    const key = receiptKey(last);
    if (last.at >= stored.checkpoint.at) {
      issued.set(cmd, { key, stamp });
      continue;
    }
    for (const phase of bp.phases) for (const wave of phase.stages.build.waves) for (const s of wave.slices) {
      if (s.verifyCmd !== cmd || !hasAcceptedSlice(bp, s)) continue;
      const prior = getStateKey(sliceEvidenceKey(bp,s), options);
      const priorRuleStamp = prior?.verificationStamps?.[cmd] ?? prior?.verificationStamp;
      if (prior?.verification?.key !== key || prior.verification.stamp !== stamp || priorRuleStamp !== stamp ||
          !(last.at >= prior.checkpoint?.at) || prior.verification.receiptRef !== prior.receiptRef) continue;
      if (!verifyStoredDelivery(bp, { ...options, sliceIds: new Set([s.id]) }).ok) continue;
      reusable.set(cmd, { receipt: last, source: s.id });
      break;
    }
  }
  return context;
}

function verifiedRun(receipts, cmd, checkpoint, verification, workspaceRoot) {
  const hasCurrent = receipts.some(r => r.name === 'run_command' && r.command === cmd && r.at >= checkpoint.at);
  const run = hasCurrent ? latestVerification(receipts, cmd, checkpoint) : verification?.reusable.get(cmd)?.receipt;
  const rule = verification?.rules.get(cmd);
  if (!rule) return run;
  if (!verification.issued.has(cmd) && !verification.reusable.has(cmd)) {
    return { passed: false, verificationGap: '需同环境的完整测试统计（预期 ' + rule.expectedTests + ' 项）、明确工作目录及有效候选；环境变化须重新建立检查点' };
  }
  return qualifies(rule, run, workspaceRoot) ? run : null;
}

// 从现有宿主资料重建计时和在途任务，不启动进程、不复制原始输出。热路径只查已声明验证约定的持棒根。
export function readVerificationRuns(bp, { appDataDir, now = Date.now(), includeWorkers = false } = {}) {
  if (bp?.version !== 3 || !bp.orchestration) return null;
  try {
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return null;
    const dir = getAntigravityRoot(appDataDir);
    const roots = new Set([family.root, ...family.previousRoots]);
    const members = [];
    for (const row of family.rows) {
      if (!roots.has(row.conversationId) && !includeWorkers) continue;
      try { members.push(readMember(row, dir, bp.workspaceRoot)); }
      catch { if (roots.has(row.conversationId)) return null; }
    }
    return summarizeRuns(bp, members, now);
  } catch { return null; }
}

function coversFiles(reports, files) {
  return files.every(path => reports.some(r => r.paths.includes(normPathKey(path))));
}

// 旧的通过记录只负责定位回执。仍按本轮作者、修复授权、模型和根会话关系逐组重放，
// 不把旧审查者计入新版本的人数，也不接纳旧验收以后补写的读回或结论。
function verifiedPreviousReview(plan, context, count, { allowedReviewModels = null, requireCoreCoverage = false } = {}) {
  const groups = Array.isArray(plan.proofGroups) && plan.proofGroups.length
    ? plan.proofGroups
    : [{ proof: plan.previous, files: plan.priorFiles }];
  const priorUniverse = new Set(Array.isArray(plan.priorFiles) && plan.priorFiles.length ? plan.priorFiles : []);
  for (const group of groups) {
    const proof = group?.proof;
    const files = group?.files || [];
    if (!proof || !files.length) return false;
    // 历史分片并集审查中，某成员可能只负责当轮其他分片；重放历史证明时以当轮全量基线文件集判交集，
    // 避免误将合法分片成员判入 excluded，随后仍严格校验 group.files 子集的完整覆盖与核心模型覆盖。
    const replayUniverse = priorUniverse.size ? priorUniverse : new Set(files);
    const { reports, error } = collectVerifiedReviewReports({
      ...context,
      checkpoint: proof.checkpoint,
      digestId: proof.checkpoint.digest,
      changedSet: replayUniverse,
      disallowedIds: new Set([...context.disallowedIds, ...proof.authors]),
      allowedReviewModels
    });
    if (error || reports.length !== proof.reviewers.length || reports.some(r =>
      !proof.reviewers.includes(r.id) || r.at > proof.acceptedAt)) return false;
    const initial = reports.filter(r => !r.final);
    if (initial.length < count || !coversFiles(initial, files)) return false;
    if (requireCoreCoverage && !coversFiles(initial.filter(r => r.isCoreReviewer), files)) return false;
  }
  return true;
}

// 实时重放核验未验收态分片账本：
// 1. 逐条回到宿主原始轨迹重核历史 PASS 分片，严禁凭本地状态盲信放行；
// 2. 强制核查所有后续检查点是否存在针对同文件（或本切片无定向）的 FAIL 结论，有则立即作废旧 PASS；
// 3. 在双审/正交（count >= 2）与 L1 核心覆盖策略下，要求每个复用文件均独立满足 count 位审查员与核心模型覆盖。
function verifiedInReviewLedger(plan, context, { allowedReviewModels = null, requireCoreCoverage = false, count = 1 } = {}) {
  if (!plan || plan.kind !== 'in_review_ledger' || !Array.isArray(plan.ledgerEntries) || !plan.ledgerEntries.length) {
    return { ok: false, reviewerIds: [] };
  }
  const needCount = Math.max(1, Math.floor(Number(count) || 1));
  const perFileNeedCount = plan.shardedUnion ? 1 : needCount;
  const reusableFiles = Array.isArray(plan.reusable) ? plan.reusable : [];
  if (!reusableFiles.length) return { ok: false, reviewerIds: [] };

  const rootSet = context.allowedRoots || new Set([context.root]);
  const rootHashSet = context.allowedRootHashes || new Set([digest(context.root)]);
  const reusableKeySet = new Set(reusableFiles.map(normPathKey));
  // FAIL 文件归属必须相对全切片目标文件集计算（合并当前 scopedFiles 与历史账本 prevScopedFiles），
  // 防止其他分片审查员仅读 modA 报 FAIL、未读 modB 时被误判为对整切片无定向 FAIL 而错误拒签 modB 复用。
  const allSliceKeySet = new Set([
    ...reusableKeySet,
    ...(context.snapshot?.scopedFiles || []).map(normPathKey),
    ...plan.ledgerEntries.flatMap(g => (g?.entry?.prevScopedFiles || []).map(normPathKey))
  ]);
  const knownSliceDigests = new Set([
    ...(Array.isArray(plan.knownSliceDigests) ? plan.knownSliceDigests : []),
    ...plan.ledgerEntries.map(g => g?.entry?.digest).filter(Boolean),
    ...(context.snapshot?.scopedDigest ? [context.snapshot.scopedDigest] : [])
  ]);

  // 预先扫描所有独立成员在各轮快照中发表的 FAIL 结论，防止旧快照 PASS 在后续快照被判 FAIL 后仍被静默复用
  const laterFails = [];
  for (const m of (context.members || [])) {
    const mRole = resolveMemberRoleName(m);
    if (rootHashSet.has(m.id) || !rootSet.has(m.parent) || !m.idle) continue;
    if (context.disallowedIds.has(m.id) || context.disallowedNames?.has(mRole.toLowerCase()) || context.disallowedNames?.has(String(m.name || '').toLowerCase())) continue;
    const passedReceipts = (m.receipts || []).filter(r => r.passed);
    for (const r of passedReceipts) {
      if (!isVerdictReceipt(r, rootHashSet)) continue;
      const vm = /^TG-REVIEW\s+([a-f0-9]{64})(?:$|\s)/.exec(String(r.report || '').split(/\r?\n/, 1)[0] || '');
      if (!vm) continue;
      const vDigest = vm[1];
      if (parseReviewVerdict(r.report, vDigest).isCleanPass) continue;
      const touched = failTouchedTargetFiles(passedReceipts, r.at, allSliceKeySet);
      laterFails.push({
        at: r.at,
        digest: vDigest,
        touched: new Set(touched),
        untargetedOnSlice: touched.length === 0 && knownSliceDigests.has(vDigest)
      });
    }
  }

  const reviewerIds = new Set();
  const verifiedByFile = new Map(reusableFiles.map(f => [f, new Set()]));
  const coreCoveredFiles = new Set();

  for (const group of plan.ledgerEntries) {
    const entry = group?.entry;
    const files = group?.files || [];
    if (!entry || !files.length || context.disallowedIds.has(entry.reviewerId)) {
      return { ok: false, reviewerIds: [] };
    }
    const replayUniverse = new Set(Array.isArray(entry.prevScopedFiles) && entry.prevScopedFiles.length ? entry.prevScopedFiles : files);
    const { reports } = collectVerifiedReviewReports({
      ...context,
      checkpoint: { digest: entry.digest, at: entry.checkpointAt },
      digestId: entry.digest,
      changedSet: replayUniverse,
      disallowedIds: new Set([...context.disallowedIds, ...(entry.authorsAtHarvest || [])]),
      allowedReviewModels,
      allowPartialPass: true
    });
    const matched = reports.find(r => !r.final && r.id === entry.reviewerId && r.at <= entry.reportAt);
    if (!matched) return { ok: false, reviewerIds: [] };
    if (!coversFiles([matched], files)) return { ok: false, reviewerIds: [] };
    // 若该条目中任一文件在 entry.reportAt 之后被其他独立成员判 FAIL（或同切片出现无定向 FAIL），立即拒绝复用
    for (const f of files) {
      const fk = normPathKey(f);
      const taintedLater = laterFails.some(lf => lf.at > entry.reportAt && (lf.untargetedOnSlice || lf.touched.has(fk)));
      if (taintedLater) return { ok: false, reviewerIds: [] };
      const set = verifiedByFile.get(f);
      if (set) set.add(matched.id);
      if (matched.isCoreReviewer) coreCoveredFiles.add(f);
    }
    reviewerIds.add(matched.id);
  }

  for (const f of reusableFiles) {
    if ((verifiedByFile.get(f)?.size || 0) < perFileNeedCount) return { ok: false, reviewerIds: [] };
    if (requireCoreCoverage && !coreCoveredFiles.has(f)) return { ok: false, reviewerIds: [] };
  }
  return { ok: true, reviewerIds: [...reviewerIds] };
}

export function computeWriteOwnershipSignature(bpId, sliceId, unownedFileVersions = [], unauthorizedWriterIds = []) {
  return digest([
    'write-ownership-ack-v1',
    String(bpId || ''),
    String(sliceId || ''),
    [...unownedFileVersions].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [...new Set(unauthorizedWriterIds)].sort()
  ]);
}

function findVerifiedWriteAck(allCoordinators, sliceId, signature, bpCreatedAt, now) {
  if (!signature || !Array.isArray(allCoordinators) || !allCoordinators.length) return null;
  const minAt = (Number(bpCreatedAt) || 0) - 999;
  for (const c of allCoordinators) {
    const hit = (c.writeAcks || []).find(w =>
      w.sliceId === sliceId && w.signature === signature && w.at <= now && w.at >= minAt
    );
    if (hit) return hit;
  }
  return null;
}

/**
 * 切片层独立证据评估（v2）：仅校对本切片局部快照、写权归属历史、审改受控转权、独立复核及本片验收命令；
 * 与本切片无关的其他切片变更不会破坏本切片证据。
 */
export function evaluateSliceEvidence({
  bp = null,
  slice,
  phase,
  members,
  root,
  previousRoots = [],
  roles,
  snapshot,
  checkpoint,
  attempts = [],
  repairAuthorized = [],
  match,
  workspaceRoot,
  requireFinal = false,
  reviewPlan = null,
  verification,
  depGraph = null,
  now = Date.now()
}) {
  const targetFiles = Array.isArray(snapshot?.scopedFiles) ? snapshot.scopedFiles : (snapshot?.files || []);
  if (!snapshot?.ok || !targetFiles.length) return missing('本切片没有可核实的范围变更：' + slice.id);
  members = withFileOperations(members, snapshot, targetFiles);
  if (new Set(members.map(m => m.id)).size !== members.length || members.some(m => !m.id)) return missing('成员身份重复或缺失');
  const { allCoordinators, allowedRoots, allowedRootHashes, owns } = resolveMemberIdentityMatcher(members, root, previousRoots);
  const issues = [];
  const structuralBlockers = [];
  if (allCoordinators.some(c => coordinatorWroteBusinessFile(c, snapshot.frozenAt))) {
    issues.push('主规划在多人工程期间直接修改了业务文件，违反主规划边界');
  }

  const authors = new Set();
  const repairers = new Set();
  const disallowedNames = new Set();
  for (const item of (Array.isArray(repairAuthorized) ? repairAuthorized : [])) {
    if (typeof item === 'string' && item.trim()) {
      if (/^[a-f0-9]{64}$/.test(item)) repairers.add(item);
      else disallowedNames.add(item.trim().toLowerCase());
    }
  }

  const sliceAttempts = (Array.isArray(attempts) ? attempts : []).filter(a => a && a.sliceId === slice.id);
  const authorizedNames = new Set([slice.owner]);
  for (const att of sliceAttempts) {
    if (['implement', 'freeze', 'repair'].includes(att.mode)) {
      if (att.memberName) authorizedNames.add(att.memberName);
      if (att.plannedOwner) authorizedNames.add(att.plannedOwner);
      if (att.memberIdentity) {
        authors.add(att.memberIdentity);
        if (att.mode === 'repair') repairers.add(att.memberIdentity);
      }
      if (att.mode === 'repair' && att.memberName) disallowedNames.add(att.memberName.toLowerCase());
    }
  }
  if (slice.transfer?.retired) authors.add(slice.transfer.retired);

  // 核实写作者身份、实际模型档位与写入范围
  const matchedWriters = [];
  const unauthorizedWriters = [];
  for (const m of members) {
    if (allowedRootHashes.has(m.id)) continue;
    const isOwner = [...authorizedNames].some(name => owns(m, name, sliceAttempts));
    // 过滤冻结基线/当前蓝图创建之前的历史写入，避免同根废弃旧蓝图的退役成员污染新蓝图验收
    const wroteInSlice = m.receipts.some(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt) && r.path && match(r.path, slice.writeScopes));
    if (!isOwner && !wroteInSlice) continue;
    if (!isOwner && wroteInSlice) {
      // 无论后续用户是否签认归属，未授权写入者永久进入 authors 不得自证复核
      authors.add(m.id);
      unauthorizedWriters.push({ id: m.id, name: displayName(resolveMemberRoleName(m)) });
      continue;
    }
    const mRole = resolveMemberRoleName(m);
    if (!m.idle) issues.push(`切片 ${slice.id} 写作者 ${displayName(mRole)} 尚未空闲交回`);

    const isRepairMember = disallowedNames.has(mRole.toLowerCase()) || disallowedNames.has(String(m.name || '').toLowerCase()) || repairers.has(m.id);
    const expectedModels = new Set();
    const addModel = (val) => { if (typeof val === 'string' && val.trim()) expectedModels.add(val.trim().toLowerCase()); };
    if (isRepairMember) {
      addModel(roles.codeReviewer);
      addModel(roles.lightReviewer);
      addModel(roles.l1Core);
      addModel(roles.l2Worker);
      addModel(roles.fixer);
    } else if (slice.tier === 'L1') {
      addModel(roles.l1Core);
    } else if (slice.transfer) {
      addModel(roles.fixer);
      addModel(roles.l2Worker);
    } else {
      addModel(roles.l2Worker);
    }
    if (m.models.length !== 1 || !expectedModels.has(verifiedMemberModel(m, members, roles).toLowerCase())) {
      issues.push(`切片 ${slice.id} 实施/修复成员 ${displayName(mRole)} 实际模型档位不符`);
    }
    const writeReceipts = m.receipts.filter(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt));
    const outOfScope = describeOutOfScopeWrites(writeReceipts, slice.writeScopes, match);
    if (outOfScope.length) {
      const hasExternal = writeReceipts.some(r => !r.path);
      const tip = hasExternal ? '（Swarm 切片内禁止用写文件工具在仓外 Temp 建脚本或临时工程，请仅用官方构建/测试命令验证）' : '';
      issues.push(`切片 ${slice.id} 成员 ${displayName(m.name)} 越界写入了范围外文件（${outOfScope.length}）：${outOfScope.slice(0, 5).join('、')}${tip}`);
    }
    if (writeReceipts.length > 0) {
      authors.add(m.id);
      if (isRepairMember) repairers.add(m.id);
      matchedWriters.push(m);
    }
  }
  const missingWrites = targetFiles.filter(path => {
    const key = normPathKey(path);
    return !matchedWriters.some(m => m.receipts.some(r => provesFile(r, key, snapshot)));
  });

  // 计算结构性写归属阻塞签名（统一使用 snapshot.versions，同时绑定所有归属不明文件与未授权写入者触及的切片文件，
  // 确保未授权成员后续再次覆盖已被授权作者触及的文件时签名必变、旧签认立即失效）
  const fileVersions = snapshot.versions || {};
  const unauthorizedTouchedSet = new Set();
  for (const uw of unauthorizedWriters) {
    const memberObj = members.find(m => m.id === uw.id);
    if (!memberObj) continue;
    for (const r of (memberObj.receipts || [])) {
      if (!isWriteReceipt(r) || !atOrAfterFrozen(r, snapshot.frozenAt) || !r.path) continue;
      const rk = normPathKey(r.path);
      const matchedTarget = targetFiles.find(tf => normPathKey(tf) === rk);
      if (matchedTarget) unauthorizedTouchedSet.add(matchedTarget);
    }
  }
  const boundFiles = [...new Set([...missingWrites, ...unauthorizedTouchedSet])].sort();
  const boundFileVersions = boundFiles.map(p => [p, fileVersions[p] || '']);
  const unauthorizedWriterIds = unauthorizedWriters.map(w => w.id);
  const ownershipSignature = (boundFiles.length || unauthorizedWriters.length)
    ? computeWriteOwnershipSignature(bp?.id || '', slice.id, boundFileVersions, unauthorizedWriterIds)
    : '';
  const verifiedWriteAck = ownershipSignature
    ? findVerifiedWriteAck(allCoordinators, slice.id, ownershipSignature, bp?.createdAt || 0, now)
    : null;

  if (!matchedWriters.length && !verifiedWriteAck) {
    issues.push(`切片 ${slice.id} 缺少可核实的授权工程师写入回执`);
  }
  if (!verifiedWriteAck) {
    for (const uw of unauthorizedWriters) {
      const msg = `切片 ${slice.id} 存在未获授权成员写入：${uw.name}，核对派工回执、直属关系及确认身份`;
      issues.push(msg);
      structuralBlockers.push(msg);
    }
    if (missingWrites.length) {
      const msg = `切片 ${slice.id} 存在归属不明的变更文件（${missingWrites.length}）：${missingWrites.slice(0, 5).map(displayName).join('、')}`;
      issues.push(msg);
      structuralBlockers.push(msg);
    }
  }

  const digestId = snapshot.scopedDigest || snapshot.digest;
  if (!checkpoint || checkpoint.digest !== digestId) return missing(`切片 ${slice.id} 需要在当前局部快照重新开始独立审查`);

  const needSliceReview = sliceRequiresReview(bp, slice);
  const disallowedIds = new Set([...authors, ...repairers, ...allowedRootHashes]);
  const reviewPolicy = resolveSliceReviewPolicy(bp, phase, slice, roles);
  const context = { members, root, allowedRoots, allowedRootHashes, disallowedIds, disallowedNames, roles, workspaceRoot, snapshot };
  let reports = [];
  let excluded = [];
  let gaps = [];
  let reviewObservations = [];
  let latestReviewObservation = null;
  let initial = [];
  let finals = [];
  let fullInitialVerified = !needSliceReview;
  let initialVerified = !needSliceReview;
  let usedLedger = false;
  let ledgerReviewerIds = [];
  let finalMissing = false;

  // 若调用方直接向 evaluateSliceEvidence 注入了 depGraph 且外部 reviewPlan 尚未经 depGraph 收紧，则原地执行规则 1 补漏校核
  let effectiveReviewPlan = reviewPlan;
  let couplingDiag = reviewPlan?.couplingSource
    ? {
        couplingSource: reviewPlan.couplingSource,
        codegraphImpactedFiles: reviewPlan.codegraphImpactedFiles || []
      }
    : null;
  if (
    effectiveReviewPlan &&
    !effectiveReviewPlan.couplingSource &&
    depGraph && typeof depGraph === 'object' && depGraph.available === true &&
    Array.isArray(effectiveReviewPlan.reusable) && effectiveReviewPlan.reusable.length &&
    Array.isArray(effectiveReviewPlan.required) && effectiveReviewPlan.required.length
  ) {
    const candidateUnits = effectiveReviewPlan.reusable.map(f => ({ id: f, files: [f] }));
    const analysis = analyzeShardCoupling(candidateUnits, effectiveReviewPlan.required, {
      workspaceRoot,
      depGraph,
      onlyRegexHighFanout: true
    });
    couplingDiag = {
      couplingSource: analysis.couplingSource,
      codegraphImpactedFiles: analysis.codegraphImpactedFiles
    };
    if (analysis.coupledIds.size > 0) {
      const moved = new Set(analysis.coupledIds);
      const nextReusable = effectiveReviewPlan.reusable.filter(f => !moved.has(f));
      const nextRequired = [...new Set([...effectiveReviewPlan.required, ...effectiveReviewPlan.reusable.filter(f => moved.has(f))])].sort();
      if (!nextReusable.length) {
        effectiveReviewPlan = null;
      } else {
        effectiveReviewPlan = {
          ...effectiveReviewPlan,
          reusable: nextReusable,
          required: nextRequired,
          ...(Array.isArray(effectiveReviewPlan.ledgerEntries) ? {
            ledgerEntries: effectiveReviewPlan.ledgerEntries
              .map(g => ({ ...g, files: (g.files || []).filter(f => !moved.has(f)) }))
              .filter(g => g.files.length > 0)
          } : {}),
          ...(Array.isArray(effectiveReviewPlan.proofGroups) ? {
            proofGroups: effectiveReviewPlan.proofGroups
              .map(g => ({ ...g, files: (g.files || []).filter(f => !moved.has(f)) }))
              .filter(g => g.files.length > 0)
          } : {})
        };
      }
    }
  } else if (!couplingDiag && depGraph && typeof depGraph === 'object') {
    const targetKeySet = new Set(targetFiles.map(normPathKey));
    const staleArr = Array.isArray(depGraph.staleFiles) ? depGraph.staleFiles : [];
    const hasRelevantStale = staleArr.some((f) => {
      const k = normPathKey(f);
      return Boolean(k && (targetKeySet.size === 0 || targetKeySet.has(k)));
    });
    couplingDiag = {
      couplingSource: depGraph.available === true && depGraph.truncated !== true && !hasRelevantStale
        ? 'codegraph'
        : 'regex_fallback',
      codegraphImpactedFiles: []
    };
  }

  if (needSliceReview) {
    const collected = collectVerifiedReviewReports({
      ...context,
      checkpoint,
      digestId,
      changedSet: new Set(targetFiles),
      allowedReviewModels: reviewPolicy.allowedReviewModels
    });
    reports = collected.reports;
    excluded = collected.excluded;
    gaps = collected.gaps;
    reviewObservations = collected.reviewObservations || [];
    latestReviewObservation = collected.latestReviewObservation || null;
    if (collected.error) issues.push(collected.error);

    initial = reports.filter(r => !r.final);
    const count = reviewPolicy.count;
    const coreCovers = (list, files) => !reviewPolicy.requireCoreCoverage || coversFiles(list.filter(r => r.isCoreReviewer), files);
    fullInitialVerified = initial.length >= count && coversFiles(initial, targetFiles) && coreCovers(initial, targetFiles);
    initialVerified = fullInitialVerified;
    if (!initialVerified) {
      if (effectiveReviewPlan?.kind === 'in_review_ledger' && !requireFinal) {
        const fresh = initial.filter(r => r.first >= checkpoint.at &&
          effectiveReviewPlan.required.some(path => r.paths.includes(normPathKey(path))));
        const freshMinCount = effectiveReviewPlan.shardedUnion ? 1 : count;
        const ledgerCheck = fresh.length >= freshMinCount && coversFiles(fresh, effectiveReviewPlan.required) && coreCovers(fresh, effectiveReviewPlan.required)
          ? verifiedInReviewLedger(effectiveReviewPlan, context, reviewPolicy)
          : { ok: false, reviewerIds: [] };
        const combinedDistinct = new Set([...fresh.map(r => r.id), ...(ledgerCheck.reviewerIds || [])]).size;
        if (ledgerCheck.ok && combinedDistinct >= count) {
          initialVerified = true;
          usedLedger = true;
          ledgerReviewerIds = ledgerCheck.reviewerIds;
        }
      } else {
        const priorReviewerIds = new Set([
          ...(effectiveReviewPlan?.previous?.reviewers || []),
          ...((effectiveReviewPlan?.proofGroups || []).flatMap(g => g?.proof?.reviewers || []))
        ]);
        const fresh = effectiveReviewPlan && !requireFinal && initial.filter(r => r.first >= checkpoint.at &&
          !priorReviewerIds.has(r.id) && effectiveReviewPlan.required.some(path => r.paths.includes(normPathKey(path))));
        initialVerified = Boolean(fresh && fresh.length >= count && coversFiles(fresh, effectiveReviewPlan.required) &&
          coreCovers(fresh, effectiveReviewPlan.required) &&
          verifiedPreviousReview(effectiveReviewPlan, context, count, reviewPolicy));
      }
      if (!initialVerified) {
        issues.push(...excluded.map(x => x.message));
        issues.push(`切片 ${slice.id} 缺少独立复核覆盖或复核成员身份不独立（改过代码或取得修复权者不得自证${reviewPolicy.requireCoreCoverage ? '；L1 切片必经核心审查模型覆盖' : ''}），缺证时须完整审查`);
      }
    }
    const allInitialReviewerCount = usedLedger
      ? new Set([...initial.map(i => i.id), ...ledgerReviewerIds]).size
      : initial.length;
    finals = reports.filter(r => r.final && allInitialReviewerCount >= count && initial.length > 0 && r.first > Math.max(...initial.map(i => i.at)));
    finalMissing = requireFinal && (!initialVerified || !coversFiles(finals, targetFiles));
    if (finalMissing) {
      issues.push(`切片 ${slice.id} 需要初审清零后新建的独立终审（final-N，须为核心审查模型），完整覆盖本片`);
    }
  }

  // 验证切片机检命令（必须由当前或前代主规划在当前快照后真实执行完成，不采信作者或审改者自测替代）
  if (slice.verifyCmd) {
    const commands = new Set([slice.verifyCmd]);
    const last = verifiedRun(allCoordinators.flatMap(c => verificationReceipts(c, commands, checkpoint)), slice.verifyCmd, checkpoint, verification, workspaceRoot);
    if (onlyInspection(slice.verifyCmd)) {
      const state = !last ? '快照后未执行' : last.passed && !last.skipped ? '已收到完整回执' : '缺少完整成功回执';
      issues.push(`切片 ${slice.id} 仅查询状态或空成功（${state}），不能作为机检。暂停后用 revise --dry-run 修订 verifyCmd，用户批准后重新交回并验证`);
    } else if (!last?.passed || last.skipped || (last.cwd && relative(workspaceRoot, resolve(workspaceRoot, last.cwd)))) {
      issues.push(`切片 ${slice.id} 缺少主规划在当前版本上完整通过的验证回执：${slice.verifyCmd}${last?.verificationGap ? '；' + last.verificationGap : ''}`);
    }
  }

  if (issues.length) {
    if (!initialVerified || finalMissing) issues.push(...new Set(gaps));
    const uncovered = list => targetFiles.filter(f => !list.some(r => r.paths.includes(normPathKey(f)))).map(displayName);
    const hasStructuralBlocker = structuralBlockers.length > 0;
    return {
      ...missing(issues.join('\n')),
      ...(hasStructuralBlocker ? {
        code: 'STRUCTURAL_BLOCKER',
        needsDecision: true,
        hasStructuralBlocker: true,
        structuralBlockers,
        ownershipSignature,
        unauthorizedWriters: unauthorizedWriters.map(w => w.name),
        acknowledgePrompt: `确认写入归属 ${slice.id} ${ownershipSignature}`
      } : {}),
      issues,
      missingWrites: verifiedWriteAck ? [] : missingWrites.map(displayName),
      initialVerified,
      missingReview: initialVerified ? [] : uncovered(initial),
      missingFinal: finalMissing ? uncovered(finals) : [],
      reviewObservations,
      latestReviewObservation,
      ...(couplingDiag || {})
    };
  }
  return {
    ok: true,
    scopedDigest: digestId,
    authors: [...authors],
    writerTiers: Object.fromEntries(matchedWriters.filter(m => !repairers.has(m.id) && /^[a-f0-9]{64}$/.test(m.id)).map(m => {
      const model = verifiedMemberModel(m, members, roles).trim().toLowerCase();
      const l1 = model === roles.l1Core?.trim().toLowerCase();
      const l2 = model === roles.l2Worker?.trim().toLowerCase();
      return [m.id, !model || l1 === l2 ? null : l1 ? 'L1' : 'L2'];
    })),
    repairers: [...repairers],
    reviewers: [...new Set([...reports.map(r => r.id), ...ledgerReviewerIds])],
    usedIncremental: Boolean(!fullInitialVerified && initialVerified),
    usedLedger,
    reviewObservations,
    latestReviewObservation,
    ...(couplingDiag || {}),
    ...(verifiedWriteAck ? { writeAcknowledged: { signature: ownershipSignature, at: verifiedWriteAck.at } } : {}),
    boardHistoryRead: reports.some(r => r.boardHistoryRead),
    independenceLevel: 'new_member_independent_review'
  };
}

export function evaluateBlueprintEvidence({
  bp = null,
  phase,
  members,
  root,
  previousRoots = [],
  roles,
  snapshot,
  checkpoint,
  stage,
  match,
  workspaceRoot,
  repairAuthorized = [],
  attempts = [],
  otherPhaseMemberNames = null,
  phaseScopes = null,
  verification,
  skipPhaseReview = false,
  allAuditSlices = null,
  verifyCommandSlices = null,
  extraRegressionCommands = [],
  preReviewedFileKeys = null,
  depGraph = null,
  now = Date.now()
}) {
  const { build, review, verify, land } = phase.stages;
  const slices = Array.isArray(allAuditSlices) && allAuditSlices.length ? allAuditSlices : build.waves.flatMap(w => w.slices);
  const cmdSlices = Array.isArray(verifyCommandSlices) ? verifyCommandSlices : build.waves.flatMap(w => w.slices);
  if (!snapshot.ok || !snapshot.files.length) return missing('没有可核实的工作树变更');
  members = withFileOperations(members, snapshot, snapshot.files);
  if (new Set(members.map(m => m.id)).size !== members.length || members.some(m => !m.id)) return missing('成员身份重复或缺失');
  if (verify.mode === 'degraded' && !snapshot.accepted) return missing('降级验证未经确认');
  const { allCoordinators, allowedRoots, allowedRootHashes, owns } = resolveMemberIdentityMatcher(members, root, previousRoots);
  if (allCoordinators.some(c => coordinatorWroteBusinessFile(c, snapshot.frozenAt))) {
    return missing('主规划在多人工程期间直接修改了业务文件，违反职责边界');
  }

  const authors = new Set();
  const disallowedNames = new Set();
  for (const item of (Array.isArray(repairAuthorized) ? repairAuthorized : [])) {
    if (typeof item === 'string' && item.trim()) {
      if (/^[a-f0-9]{64}$/.test(item)) authors.add(item);
      else disallowedNames.add(item.trim().toLowerCase());
    }
  }
  const repairMembersBySlice = new Map();
  for (const att of (Array.isArray(attempts) ? attempts : [])) {
    if (!att || att.mode !== 'repair') continue;
    if (att.memberIdentity) authors.add(att.memberIdentity);
    if (att.memberName) disallowedNames.add(att.memberName.toLowerCase());
    if (att.sliceId && att.memberName) {
      if (!repairMembersBySlice.has(att.sliceId)) repairMembersBySlice.set(att.sliceId, new Set());
      repairMembersBySlice.get(att.sliceId).add(att.memberName);
    }
  }

  const allowedRepairModels = new Set(
    [roles.codeReviewer, roles.lightReviewer, roles.l1Core, roles.l2Worker, roles.fixer]
      .filter(Boolean)
      .map(m => String(m).trim().toLowerCase())
  );
  for (const slice of slices) {
    const sliceAttempts = attempts.filter(a => a?.sliceId === slice.id);
    const owners = members.filter(m => owns(m, slice.owner, sliceAttempts));
    const expectedModels = new Set(
      slice.tier === 'L1'
        ? [roles.l1Core].filter(Boolean)
        : (slice.transfer ? [roles.fixer, roles.l2Worker].filter(Boolean) : [roles.l2Worker].filter(Boolean))
    );
    if (slice.transfer) {
      const retired = members.find(m => m.id === slice.transfer.retired);
      if (!retired?.idle || !retired.killed || !allowedRoots.has(retired.parent) || resolveMemberRoleName(retired) !== slice.transfer.from ||
          retired.receipts.some(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt) && (!r.path || !match(r.path, slice.writeScopes)))) return missing('替补交接证据不符');
      authors.add(retired.id);
    }
    const repairIdsForSlice = new Set(sliceAttempts.filter(a => a.mode === 'repair' && a.memberIdentity).map(a => a.memberIdentity));
    const hasSameNameRepair = repairMembersBySlice.get(slice.id)?.has(slice.owner);
    const liveOwners = owners.filter(o => !o.killed);
    const multiOwnerAllowed = owners.length > 1 && hasSameNameRepair && liveOwners.length <= 1 &&
      owners.every(o => sliceAttempts.some(a => a.memberIdentity === o.id));
    if (owners.length === 0 || (owners.length > 1 && !multiOwnerAllowed) || !expectedModels.size) {
      return missing('实施者身份、档位或收口未确认：' + slice.id);
    }
    let totalOwnerWrites = 0;
    for (const owner of owners) {
      const isRepairOwner = repairIdsForSlice.has(owner.id);
      const actualModel = verifiedMemberModel(owner, members, roles);
      const modelOk = isRepairOwner
        ? allowedRepairModels.has(actualModel.trim().toLowerCase())
        : expectedModels.has(actualModel);
      if (!owner.idle || owner.models.length !== 1 || !modelOk) {
        return missing('实施者身份、档位或收口未确认：' + slice.id);
      }
      if (allowedRootHashes.has(owner.id)) return missing('协调者不能冒充独立成员');
      const files = owner.receipts.filter(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt));
      const ownerOutOfScope = describeOutOfScopeWrites(files, slice.writeScopes, match);
      if (ownerOutOfScope.length) {
        return missing(`写入范围未确认：${slice.id}（越界：${ownerOutOfScope.slice(0, 5).join('、')}）`);
      }
      totalOwnerWrites += files.length;
      authors.add(owner.id);
    }
    if (totalOwnerWrites === 0) {
      return missing('写入范围未确认：' + slice.id);
    }

    // 若存在受控审改修复成员，同样核验模型档位与范围并计入 authors（不得自证）
    for (const repairName of (repairMembersBySlice.get(slice.id) || [])) {
      const matchedRepairMembers = members.filter(
        m => owns(m, repairName, sliceAttempts)
      );
      if (matchedRepairMembers.length === 0) return missing('受控审改修复成员状态未确认：' + slice.id);
      for (const rm of matchedRepairMembers) {
        if (!rm.idle) return missing('受控审改修复成员状态未确认：' + slice.id);
        if (rm.models.length !== 1 || !allowedRepairModels.has(verifiedMemberModel(rm, members, roles).trim().toLowerCase())) {
          return missing('受控审改修复成员模型档位不符：' + slice.id);
        }
        const rFiles = rm.receipts.filter(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt));
        const repairOutOfScope = describeOutOfScopeWrites(rFiles, slice.writeScopes, match);
        if (repairOutOfScope.length) {
          return missing(`受控审改修复成员越界写入：${slice.id}（${repairOutOfScope.slice(0, 5).join('、')}）`);
        }
        authors.add(rm.id);
      }
    }
  }
  const changed = new Set(snapshot.files);
  const changedKeys = new Set(snapshot.files.map(normPathKey));
  // 若某切片存在经根会话用户显式签认的写入归属（确认写入归属 <切片ID> <签名>），
  // 阶段合流核验同样实时重验签名与逐文件内容哈希：
  // 仅在 phaseVersions[filePath] === ackVer 精确匹配时采信该文件并豁免该文件上的已签认未授权写入者，
  // 绝不把单切片未授权写入者提升为全阶段 authors（防止跨切片/改写漂白），且永久保留在 disallowedReviewers 禁止自证。
  const ackedFileKeys = new Set();
  const ackedUnauthorizedByFile = new Map();
  const ackedDisallowedReviewers = new Set();
  const grantFileAck = (filePath, writerIds) => {
    const fk = normPathKey(filePath);
    ackedFileKeys.add(fk);
    if (!ackedUnauthorizedByFile.has(fk)) ackedUnauthorizedByFile.set(fk, new Set());
    for (const uid of writerIds) {
      ackedUnauthorizedByFile.get(fk).add(uid);
      ackedDisallowedReviewers.add(uid);
    }
  };
  if (bp?.id) {
    const phaseVersions = snapshot.versions || {};
    for (const slice of slices) {
      const ack = bp.runtime?.sliceEvidence?.[slice.id]?.writeAck;
      if (ack && /^[a-f0-9]{64}$/.test(ack.signature || '') && ack.files && typeof ack.files === 'object') {
        const ackEntries = Object.entries(ack.files);
        const ackWriterIds = Array.isArray(ack.unauthorizedWriterIds) ? ack.unauthorizedWriterIds : [];
        const expectedSig = computeWriteOwnershipSignature(bp.id, slice.id, ackEntries, ackWriterIds);
        if (expectedSig === ack.signature && findVerifiedWriteAck(allCoordinators, slice.id, ack.signature, bp.createdAt || 0, now)) {
          for (const [filePath, ackVer] of ackEntries) {
            if (phaseVersions[filePath] === ackVer) {
              grantFileAck(filePath, ackWriterIds);
            }
          }
          for (const uid of ackWriterIds) ackedDisallowedReviewers.add(uid);
          continue;
        }
      }
      // 兼容仅发过根会话签认口令、尚未显式运行 acknowledge-writes 落盘的场景
      const sliceTargets = snapshot.files.filter(f => match(f, slice.writeScopes));
      if (!sliceTargets.length) continue;
      const sliceUnowned = sliceTargets.filter(path => {
        const key = normPathKey(path);
        return !members.some(m => authors.has(m.id) && m.receipts.some(r => provesFile(r, key, snapshot)));
      });
      const sliceUnauthorized = members.filter(m =>
        !allowedRootHashes.has(m.id) && !authors.has(m.id) &&
        m.receipts.some(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt) && r.path && match(r.path, slice.writeScopes))
      );
      if (!sliceUnowned.length && !sliceUnauthorized.length) continue;
      const sliceUnauthorizedTouched = new Set();
      for (const m of sliceUnauthorized) {
        for (const r of (m.receipts || [])) {
          if (!isWriteReceipt(r) || !atOrAfterFrozen(r, snapshot.frozenAt) || !r.path) continue;
          const rk = normPathKey(r.path);
          const matchedTarget = sliceTargets.find(tf => normPathKey(tf) === rk);
          if (matchedTarget) sliceUnauthorizedTouched.add(matchedTarget);
        }
      }
      const boundSliceFiles = [...new Set([...sliceUnowned, ...sliceUnauthorizedTouched])].sort();
      const sig = computeWriteOwnershipSignature(
        bp.id,
        slice.id,
        boundSliceFiles.map(p => [p, phaseVersions[p] || '']),
        sliceUnauthorized.map(m => m.id)
      );
      if (findVerifiedWriteAck(allCoordinators, slice.id, sig, bp.createdAt || 0, now)) {
        const uIds = sliceUnauthorized.map(m => m.id);
        for (const p of boundSliceFiles) grantFileAck(p, uIds);
        for (const uid of uIds) ackedDisallowedReviewers.add(uid);
      }
    }
  }
  for (const m of members) {
    if (authors.has(m.id)) continue;
    const unackedWrite = (m.receipts || []).some(r => {
      if (!isWriteReceipt(r) || !atOrAfterFrozen(r, snapshot.frozenAt) || !r.path) return false;
      const rk = normPathKey(r.path);
      if (!changedKeys.has(rk)) return false;
      return !ackedUnauthorizedByFile.get(rk)?.has(m.id);
    });
    if (unackedWrite) return missing('成员归属异常：非作者写入了交付范围');
  }
  for (const path of snapshot.files) {
    const key = normPathKey(path);
    if (ackedFileKeys.has(key)) continue;
    if (!members.some(m => authors.has(m.id) && m.receipts.some(r => provesFile(r, key, snapshot)))) {
      return missing('存在未合流或归属不明的变更');
    }
  }
  const id = snapshot.digest;
  if (!checkpoint || checkpoint.digest !== id) return missing('需要在当前快照重新开始审查');

  let reports = [];
  let reviewObservations = [];
  let latestReviewObservation = null;
  let finalRequired = false;
  let phaseCouplingDiag = null;
  if (!skipPhaseReview) {
    const preReviewedSet = preReviewedFileKeys instanceof Set ? new Set(preReviewedFileKeys) : new Set();
    if (preReviewedSet.size > 0 && depGraph && typeof depGraph === 'object') {
      const preReviewedFiles = snapshot.files.filter(f => preReviewedSet.has(normPathKey(f)));
      const changedTriggerFiles = snapshot.files.filter(f => !preReviewedSet.has(normPathKey(f)));
      if (preReviewedFiles.length > 0 && changedTriggerFiles.length > 0) {
        const analysis = analyzeShardCoupling(
          preReviewedFiles.map(f => ({ id: f, files: [f] })),
          changedTriggerFiles,
          { workspaceRoot, depGraph, onlyRegexHighFanout: true }
        );
        for (const impactedFile of analysis.coupledIds) {
          preReviewedSet.delete(normPathKey(impactedFile));
        }
        phaseCouplingDiag = {
          couplingSource: analysis.couplingSource,
          codegraphImpactedFiles: analysis.codegraphImpactedFiles
        };
      }
    }
    const requiredAuditFiles = snapshot.files.filter(f => !preReviewedSet.has(normPathKey(f)));
    const auditTargetFiles = requiredAuditFiles.length > 0 ? requiredAuditFiles : snapshot.files;
    const phaseReviewPolicy = resolvePhaseReviewPolicy(phase, roles);
    const collected = collectVerifiedReviewReports({
      members, workspaceRoot,
      root,
      allowedRoots,
      allowedRootHashes,
      checkpoint,
      digestId: id,
      changedSet: new Set(auditTargetFiles), snapshot,
      disallowedIds: new Set([...authors, ...ackedDisallowedReviewers, ...allowedRootHashes]),
      disallowedNames,
      roles,
      allowedReviewModels: phaseReviewPolicy.allowedReviewModels
    });
    reviewObservations = collected.reviewObservations || [];
    latestReviewObservation = collected.latestReviewObservation || null;
    if (collected.error) {
      return {
        ...missing(collected.error),
        reviewObservations,
        latestReviewObservation,
        ...(phaseCouplingDiag || {})
      };
    }
    reports = collected.reports;
    const { excluded, gaps } = collected;

    const initial = reports.filter(r => !r.final);
    const covers = list => auditTargetFiles.every(path => list.some(r => r.paths.includes(normPathKey(path))));
    const minInitial = phaseReviewPolicy.count;
    const phaseCoreCovers = covers(initial.filter(r => r.isCoreReviewer));
    if (initial.length < minInitial || !covers(initial) || !phaseCoreCovers) {
      const sharding = planReviewShards(auditTargetFiles, { fileBytes: snapshot.fileBytes, lineCounts: snapshot.lineCounts });
      const shardTip = sharding.sharded
        ? [`阶段变更体量较大（约 ${Math.round(sharding.totalEstTokens / 1000)}K tokens / ${sharding.totalFiles} 文件），建议拆分为 ${sharding.shards.length} 个分片并行派审（并集覆盖 100% 且全覆盖核心审查模型即可签发）`]
        : [];
      return {
        ...missing([...excluded.map(x => x.message), ...gaps, ...shardTip, '独立审查覆盖或实际模型档位不足'].join('\n')),
        reviewObservations,
        latestReviewObservation,
        ...(phaseCouplingDiag || {})
      };
    }
    finalRequired = review.requireCleanFinalAudit || checkpoint.repairs >= 2 || auditTargetFiles.length > 35 || snapshot.lineCount > 500;
    const finals = reports.filter(r => r.final && r.first > Math.max(...initial.map(i => i.at)));
    if (finalRequired && !covers(finals)) {
      return {
        ...missing([...gaps, '需要清零后新建的独立终审（须为核心审查模型），且须覆盖本次变更'].join('\n')),
        reviewObservations,
        latestReviewObservation,
        ...(phaseCouplingDiag || {})
      };
    }
  }
  if (stage !== 'review') {
    let effectiveVerifyCheckpoint = checkpoint;
    if (skipPhaseReview) {
      const effectivePhaseScopes = Array.isArray(phaseScopes) && phaseScopes.length
        ? phaseScopes
        : [...(phase.stages?.freeze?.sharedFiles || []), ...slices.flatMap(s => s.writeScopes || [])];
      let maxWriteAt = checkpoint.at;
      for (const m of members) {
        for (const r of (m.receipts || [])) {
          const endAt = Math.max(
            Number(r.completedAt) || 0,
            (Number(r.at) || 0) + (r.atTruncatedToSecond ? 999 : 0),
            (Number(r.completedAt) || 0) + (r.completedAtTruncatedToSecond ? 999 : 0)
          );
          if (!(endAt > maxWriteAt)) continue;
          const isRelevantWrite = (isWriteReceipt(r) && (!r.path || match(r.path, effectivePhaseScopes))) ||
            (r.name === 'run_command' && (r.fileOperation || (Array.isArray(r.operations) && r.operations.length > 0)));
          if (isRelevantWrite) {
            maxWriteAt = endAt;
          }
        }
      }
      if (maxWriteAt > checkpoint.at) {
        effectiveVerifyCheckpoint = { ...checkpoint, at: maxWriteAt };
      }
    }
    if (verify.visualCheck && !hasVisualEvidence(members, authors, reports, roles, effectiveVerifyCheckpoint, root, allowedRoots)) {
      return missing('缺少独立视觉验收：需要浏览器拍摄、独立视觉成员读取同图及控制台核对回执');
    }
    if (onlyInspection(land.regressionCmd)) return missing('阶段回归必须执行实际验证，查询或空成功不算通过');
    const extraRegList = (Array.isArray(extraRegressionCommands) ? extraRegressionCommands : []).filter(Boolean);
    const commands = new Set([...cmdSlices.map(s => s.verifyCmd), land.regressionCmd, ...extraRegList]);
    const receipts = allCoordinators.flatMap(c => verificationReceipts(c, commands, effectiveVerifyCheckpoint));
    const gaps = [];
    for (const cmd of commands) {
      const last = verifiedRun(receipts, cmd, effectiveVerifyCheckpoint, verification, workspaceRoot);
      if (cmd && last?.passed && !last.skipped && (!last.cwd || !relative(workspaceRoot, resolve(workspaceRoot, last.cwd)))) continue;
      const owners = cmdSlices.filter(s => s.verifyCmd === cmd).map(s => `切片 ${s.id}`);
      if (land.regressionCmd === cmd) owners.push('阶段回归');
      if (extraRegList.includes(cmd) && land.regressionCmd !== cmd) owners.push('前序返修阶段回归');
      let reason = last?.verificationGap;
      if (!cmd) reason = '未登记验证命令';
      else if (!last) {
        const attempts = receipts.filter(r => r.name === 'run_command' && r.command === cmd);
        const latest = attempts.reduce((at, r) => r.at > at ? r.at : at, 0);
        if (!latest) reason = '未找到批准原文对应的主规划回执';
        else if (latest < effectiveVerifyCheckpoint.at) reason = '仅有快照前的回执，请在阶段快照后重跑';
        else reason = attempts.some(r => r.at === latest && !r.started) ? '最新回执无法唯一配对或不符合验证约定' : '仅启动，尚无终态';
      } else if (!reason) {
        if (last.skipped) reason = '验证有跳过或测试统计未通过';
        else if (!last.passed) reason = '执行失败或回执不完整';
        else reason = '工作目录与工作区根目录不符';
      }
      gaps.push(`${owners.join('、')}：${reason}：${cmd || ''}`);
    }
    if (gaps.length) return missing(redactCredentialText('需要当前工作区、当前版本对应的完整验证回执：\n' + gaps.join('\n')));
  }
  // 系统观察者（monitor/narrator）与闲置 browser 不占业务写权，宿主要求保留时不得阻断 land 收口；
  // 跨阶段并行期间（存在其他未完成阶段），严格属于其他未完成阶段且未碰本阶段写范围的在途工程师不阻断当前阶段提前 land。
  if (stage === 'land') {
    const phaseOwnNames = new Set(slices.map(s => String(s.owner || '').toLowerCase()));
    for (const att of (Array.isArray(attempts) ? attempts : [])) {
      if (att?.memberName) phaseOwnNames.add(String(att.memberName).toLowerCase());
      if (att?.plannedOwner) phaseOwnNames.add(String(att.plannedOwner).toLowerCase());
    }
    const reviewerIds = new Set(reports.map(r => r.id));
    const otherNames = otherPhaseMemberNames instanceof Set ? otherPhaseMemberNames : new Set();
    const effectivePhaseScopes = Array.isArray(phaseScopes) && phaseScopes.length
      ? phaseScopes
      : [...(phase.stages?.freeze?.sharedFiles || []), ...slices.flatMap(s => s.writeScopes || [])];
    const exemptOtherPhaseIds = new Set();
    if (otherNames.size > 0) {
      for (const m of members) {
        const lower = resolveMemberRoleName(m).toLowerCase();
        if (allowedRoots.has(m.parent) && otherNames.has(lower) && !phaseOwnNames.has(lower) &&
            !authors.has(m.id) && !reviewerIds.has(m.id) &&
            !m.receipts.some(r => isWriteReceipt(r) && r.path && match(r.path, effectivePhaseScopes))) {
          exemptOtherPhaseIds.add(m.id);
        }
      }
    }
    const unretired = members.some((m) => {
      if (allowedRootHashes.has(m.id) || isExemptFromLandRetirement(m)) return false;
      if (exemptOtherPhaseIds.has(m.id)) return false;
      // 属于其他未完成阶段豁免成员的嵌套子代理（未碰本阶段写范围）同步豁免
      if (exemptOtherPhaseIds.size > 0 && exemptOtherPhaseIds.has(digest(m.parent)) &&
          !authors.has(m.id) && !reviewerIds.has(m.id) &&
          !m.receipts.some(r => isWriteReceipt(r) && r.path && match(r.path, effectivePhaseScopes))) {
        return false;
      }
      return !m.killed || !m.idle;
    });
    if (unretired) {
      return missing('仍有在途或未退役业务成员');
    }
  }
  return {
    ok: true,
    authors: [...authors],
    reviewers: reports.map(r => r.id),
    finalRequired,
    reviewObservations,
    latestReviewObservation,
    ...(phaseCouplingDiag || {}),
    boardHistoryRead: reports.some(r => r.boardHistoryRead),
    independenceLevel: 'new_member_independent_review'
  };
}

function hasVisualEvidence(members, authors, reports, roles, checkpoint, root, allowedRoots = new Set([root])) {
  const clearedAt = reports.length ? Math.max(...reports.map(r => r.at)) : checkpoint.at;
  const rootHashSet = new Set([...allowedRoots].map(r => digest(r)));
  for (const observer of members) {
    const obsRole = resolveMemberRoleName(observer);
    if (!allowedRoots.has(observer.parent) || !/^visual-\d+$/.test(obsRole) || !observer.idle || authors.has(observer.id) ||
        reports.some(r => r.id === observer.id) || observer.models.length !== 1 || verifiedMemberModel(observer, members, roles) !== roles.visualReviewer ||
        observer.tools.some(tool => !isAllowedReadOnlyReviewTool(tool, observer))) continue;
    const viewed = observer.receipts.filter(r => r.passed && r.at >= clearedAt && r.name === 'read_file');
    const pass = observer.receipts.filter(r => isVerdictReceipt(r, rootHashSet) && r.at >= clearedAt && r.report.startsWith('TG-VISUAL ' + checkpoint.digest + ' ')).at(-1);
    if (!pass?.report.startsWith('TG-VISUAL ' + checkpoint.digest + ' PASS\n') || !/控制台|console/i.test(pass.report)) continue;
    for (const browser of members) {
      const browserType = String(browser.descriptor?.typeName || browser.name || '').toLowerCase();
      if (browser.id === observer.id || browserType !== 'browser' || !browser.idle) continue;
      const captures = browser.receipts.filter(r => r.passed && r.at >= clearedAt && r.at < pass.at);
      const hasConsole = captures.some(r => /console/i.test(r.name) || (r.name === 'webview_browser' && r.hasConsoleCheck === true));
      const hasMatchingShot = captures.some(r => {
        if (!(/screenshot/i.test(r.name) || r.name === 'webview_browser')) return false;
        const shotKey = r.rawAbsPath ? absPathKey(r.rawAbsPath) : '';
        const shotRel = r.path || '';
        if (!shotKey && !shotRel) return false;
        return viewed.some(v => {
          const sameFile = shotKey && v.rawAbsPath
            ? absPathKey(v.rawAbsPath) === shotKey
            : Boolean(shotRel && v.path === shotRel);
          return sameFile && v.at >= r.at && v.at <= pass.at;
        });
      });
      if (hasConsole && hasMatchingShot) return true;
    }
  }
  return false;
}

function v2BlueprintStateScope(bp) {
  return `v2bp_${digest([resolve(bp.workspaceRoot || ''), String(bp.id || '')]).slice(0, 12)}`;
}

function evidenceKey(bp, phase) {
  if (Number(bp?.version || 1) >= 2) {
    return `${v2BlueprintStateScope(bp)}::delivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, phase.id]).slice(0, 24)}`;
  }
  return `${bp.activeConversationId}::delivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, phase.id]).slice(0, 24)}`;
}

export function sliceEvidenceKey(bp, slice) {
  if (Number(bp?.version || 1) >= 2) {
    return `${v2BlueprintStateScope(bp)}::sliceDelivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.version === 3 ? 'v3' : bp.approvalHash, slice.id]).slice(0, 24)}`;
  }
  return `${bp.activeConversationId}::sliceDelivery::${digest([resolve(bp.workspaceRoot), bp.id, bp.createdAt, bp.approvalHash, slice.id]).slice(0, 24)}`;
}

function collectBlueprintFamilyRows(bp, { appDataDir }) {
  const root = bp.activeConversationId;
  const rootIds = Number(bp?.version || 1) >= 2
    ? [...new Set([root, ...(Array.isArray(bp.runtime?.previousRoots) ? bp.runtime.previousRoots : [])].filter(Boolean))]
    : [root];
  const byId = new Map();
  let anchor = null;
  for (const rid of rootIds) {
    const rows = readConversationFamilySummaries(rid, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
    for (const r of rows) {
      if (!byId.has(r.conversationId)) byId.set(r.conversationId, r);
      if (r.conversationId === root) anchor = r;
    }
  }
  const allRows = [...byId.values()];
  if (!anchor || anchor.parentConversationId || !anchor.projectId || allRows.some(r => r.projectId !== anchor.projectId ||
      r.workspaceUris.length !== 1 || relative(resolve(bp.workspaceRoot), fileURLToPath(r.workspaceUris[0])))) {
    return null;
  }
  return { root, previousRoots: rootIds.filter(r => r !== root), rows: allRows };
}

// 只保存原有脏文件的路径摘要和内容摘要，不能把用户先前的改动归给新派出的成员。
function readActiveRootActor(workspaceRoot, conversationId, { appDataDir }) {
  if (!conversationId || !workspaceRoot) return null;
  const row = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 1 })
    .find(r => r.conversationId === conversationId);
  if (!row || row.parentConversationId || !row.projectId || row.workspaceUris.length !== 1 ||
      relative(resolve(workspaceRoot), fileURLToPath(row.workspaceUris[0]))) return null;
  return readMember(row, getAntigravityRoot(appDataDir), workspaceRoot);
}

export function hasRevisionApproval(bp, signature, { appDataDir, now }) {
  try {
    const actor = readActiveRootActor(bp.workspaceRoot, bp.activeConversationId, { appDataDir });
    if (!actor) return false;
    return actor.revisions.some(r => r.signature === signature && r.at <= now && r.at >= bp.createdAt - 999);
  } catch { return false; }
}

/**
 * 核验根会话用户针对硬熔断切片发送的显式解锁指令：
 * - `批准续修 <sliceId> <1-5> <signature64>`：追加 N 轮返修预算
 * - `收敛放行 <sliceId> <signature64>`：切入仅拦 Critical/越权/崩溃/数据损坏收敛口径并追加 2 轮收口预算
 */
export function hasRepairHardStopApproval(bp, sliceId, signature, { appDataDir, now = Date.now() } = {}) {
  try {
    if (!bp?.activeConversationId || !sliceId || !/^[a-f0-9]{64}$/.test(signature || '')) {
      return { ok: false, mode: '', extraRounds: 0, at: 0 };
    }
    const actor = readActiveRootActor(bp.workspaceRoot, bp.activeConversationId, { appDataDir });
    if (!actor) return { ok: false, mode: '', extraRounds: 0, at: 0 };
    const minAt = (Number(bp.createdAt) || 0) - 999;
    const converge = (actor.convergeApprovals || [])
      .filter(a => a.sliceId === sliceId && a.signature === signature && a.at <= now && a.at >= minAt)
      .sort((a, b) => b.at - a.at)[0];
    const extend = (actor.repairApprovals || [])
      .filter(a => a.sliceId === sliceId && a.signature === signature && a.at <= now && a.at >= minAt)
      .sort((a, b) => b.at - a.at)[0];
    if (converge && (!extend || converge.at >= extend.at)) {
      return { ok: true, mode: 'converge_critical_only', extraRounds: 2, at: converge.at };
    }
    if (extend) {
      return { ok: true, mode: 'extend', extraRounds: extend.extraRounds, at: extend.at };
    }
    return { ok: false, mode: '', extraRounds: 0, at: 0 };
  } catch {
    return { ok: false, mode: '', extraRounds: 0, at: 0 };
  }
}

/**
 * 核验根会话用户针对历史脏文件/未授权写入发送的显式归属签认（确认写入归属 <sliceId> <signature64>）。
 */
export function hasWriteAcknowledgementApproval(bp, sliceId, signature, { appDataDir, now = Date.now() } = {}) {
  try {
    if (!bp?.activeConversationId || !sliceId || !/^[a-f0-9]{64}$/.test(signature || '')) return null;
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return null;
    const roots = new Set([family.root, ...family.previousRoots]);
    const dir = getAntigravityRoot(appDataDir);
    const coordinators = [];
    for (const row of family.rows) {
      if (!roots.has(row.conversationId)) continue;
      try { coordinators.push(readMember(row, dir, bp.workspaceRoot)); } catch { /* skip unreadable */ }
    }
    return findVerifiedWriteAck(coordinators, sliceId, signature, bp.createdAt || 0, now);
  } catch {
    return null;
  }
}

function evaluateRepairUnlocksFromCoordinators(coordinators, sliceId, {
  minAt = 0,
  now = Date.now(),
  recordedSignatures = [],
  phaseReviewSignatures = []
} = {}) {
  const bySig = new Map();
  for (const c of (coordinators || [])) {
    for (const a of (c.repairApprovals || [])) {
      if (a.sliceId !== sliceId || a.at > now || a.at < minAt) continue;
      const prev = bySig.get(a.signature);
      if (!prev || a.at > prev.at) bySig.set(a.signature, { mode: 'extend', extraRounds: a.extraRounds, at: a.at });
    }
    for (const a of (c.convergeApprovals || [])) {
      if (a.sliceId !== sliceId || a.at > now || a.at < minAt) continue;
      const prev = bySig.get(a.signature);
      // 与 hasRepairHardStopApproval 对齐：同时间戳优先 converge，否则以最新时间戳为准
      if (!prev || a.at >= prev.at) bySig.set(a.signature, { mode: 'converge_critical_only', extraRounds: 2, at: a.at });
    }
  }
  const recordedSet = new Set((Array.isArray(recordedSignatures) ? recordedSignatures : []).filter(s => /^[a-f0-9]{64}$/.test(s || '')));
  const phaseReviewSigSet = new Set((Array.isArray(phaseReviewSignatures) ? phaseReviewSignatures : []).filter(s => /^[a-f0-9]{64}$/.test(s || '')));
  let extraRounds = 0;
  let phaseReviewExtraRounds = 0;
  let hasVerifiedConverge = false;
  const verifiedSignatures = [];
  for (const sig of recordedSet) {
    const rec = bySig.get(sig);
    if (rec) {
      extraRounds += rec.extraRounds;
      if (phaseReviewSigSet.has(sig)) phaseReviewExtraRounds += rec.extraRounds;
      if (rec.mode === 'converge_critical_only') hasVerifiedConverge = true;
      verifiedSignatures.push(sig);
    }
  }
  return {
    extraRounds,
    phaseReviewExtraRounds,
    convergeMode: hasVerifiedConverge ? 'critical_only' : '',
    verifiedSignatures
  };
}

/**
 * 实时从根会话（含历史接力根）转录中核验某切片已获批的返修硬熔断解锁记录与收敛口径，
 * 杜绝直接编辑 .tiangong/swarm-blueprint.json 伪造 extraRepairBudget 或 convergeMode。
 */
export function resolveVerifiedRepairUnlocks(bp, sliceId, {
  appDataDir,
  now = Date.now(),
  recordedSignatures = [],
  phaseReviewSignatures = []
} = {}) {
  try {
    if (!bp?.activeConversationId || !sliceId) {
      return { verified: false, extraRounds: 0, phaseReviewExtraRounds: 0, convergeMode: '', verifiedSignatures: [] };
    }
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return { verified: false, extraRounds: 0, phaseReviewExtraRounds: 0, convergeMode: '', verifiedSignatures: [] };
    const dir = getAntigravityRoot(appDataDir);
    const roots = new Set([family.root, ...family.previousRoots]);
    const coordinators = [];
    for (const row of family.rows) {
      if (!roots.has(row.conversationId)) continue;
      const logPath = join(dir, 'brain', row.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!existsSync(logPath)) continue;
      try { coordinators.push(readMember(row, dir, bp.workspaceRoot)); } catch { /* skip unreadable */ }
    }
    if (!coordinators.length) return { verified: false, extraRounds: 0, phaseReviewExtraRounds: 0, convergeMode: '', verifiedSignatures: [] };
    const minAt = (Number(bp.createdAt) || 0) - 999;
    return {
      verified: true,
      ...evaluateRepairUnlocksFromCoordinators(coordinators, sliceId, { minAt, now, recordedSignatures, phaseReviewSignatures })
    };
  } catch {
    return { verified: false, extraRounds: 0, phaseReviewExtraRounds: 0, convergeMode: '', verifiedSignatures: [] };
  }
}

/**
 * 核验 --repair-kind build 是否存在真实的构建/测试失败回执，
 * 防止主规划在零编译失败证据（或当前快照实际为审查 FAIL）时借 build 类型绕过审查返修熔断。
 */
export function inspectBuildRepairEligibility(bp, phase, slice, { dataDir, appDataDir, now = Date.now() } = {}) {
  try {
    if (!bp?.orchestration || bp.version !== 3) return { ok: true, unavailable: true };
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return { ok: true, unavailable: true };
    const dir = getAntigravityRoot(appDataDir);
    const rootLogPath = join(dir, 'brain', family.root, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (!existsSync(rootLogPath)) return { ok: true, unavailable: true };
    const rootSet = new Set([family.root, ...family.previousRoots]);
    const members = [];
    for (const row of family.rows) {
      const logPath = join(dir, 'brain', row.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (!existsSync(logPath)) continue;
      try {
        members.push(readMember(row, dir, bp.workspaceRoot));
      } catch {
        if (rootSet.has(row.conversationId)) {
          return { ok: false, code: 'BUILD_CHECK_FAILED', message: '根会话转录不可读，无法核实构建失败证据。' };
        }
      }
    }
    const stored = getStateKey(sliceEvidenceKey(bp, slice), { dataDir, now }) || {};
    const phaseStored = getStateKey(evidenceKey(bp, phase), { dataDir, now });
    const frozenAt = stored.frozenAt || phaseStored?.frozenAt || bp.runtime?.baseline?.frozenAt || bp.createdAt || 0;
    const sliceAttempts = (bp.runtime?.attempts || []).filter(a => a && a.sliceId === slice.id && a.status !== 'aborted');
    const lastAttemptAt = Math.max(0, ...sliceAttempts.map(a => Number(a.requestedAt || 0)));
    const floorAt = Math.max(frozenAt, lastAttemptAt) - 999;

    const { allowedRoots, allowedRootHashes } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
    const sliceEv = bp.runtime?.sliceEvidence?.[slice.id] || {};
    const disallowedIds = new Set([...(sliceEv.authors || []), ...(sliceEv.repairers || []), ...allowedRootHashes]);

    let latestFailedCmdAt = 0;
    let latestReviewFailAt = 0;
    const curDigest = stored?.checkpoint?.digest || '';
    const cpAt = Number(stored?.checkpoint?.at || 0);

    for (const m of members) {
      for (const r of (m.receipts || [])) {
        if (r.command && !r.passed && r.at >= floorAt) {
          const ts = Number.isFinite(r.completedAt) ? r.completedAt : r.at;
          if (ts > latestFailedCmdAt) latestFailedCmdAt = ts;
        }
        if (curDigest && !allowedRootHashes.has(m.id) && allowedRoots.has(m.parent) && !disallowedIds.has(m.id) &&
            r.at >= cpAt && isVerdictReceipt(r, allowedRootHashes) &&
            matchesReviewDigestHeader(r.report, curDigest)) {
          const parsedVerdict = parseReviewVerdict(r.report, curDigest);
          if (!parsedVerdict.isCleanPass && r.at > latestReviewFailAt) latestReviewFailAt = r.at;
        }
      }
    }

    if (latestFailedCmdAt <= 0) {
      return {
        ok: false,
        code: 'BUILD_FAILURE_EVIDENCE_REQUIRED',
        message: `切片 ${slice.id} 在当前轮次未检测到真实的构建或测试失败命令回执，禁止以 --repair-kind build 绕过审查熔断；若修复审查缺陷请使用 --repair-kind review。`
      };
    }
    if (latestReviewFailAt > 0 && latestReviewFailAt >= latestFailedCmdAt) {
      return {
        ok: false,
        code: 'BUILD_FAILURE_EVIDENCE_REQUIRED',
        message: `切片 ${slice.id} 当前快照在最近失败命令之后存在独立审查 FAIL 结论，请使用 --repair-kind review 修复审查缺陷。`
      };
    }
    return { ok: true, latestFailedCmdAt };
  } catch {
    return { ok: false, code: 'BUILD_CHECK_FAILED', message: '核验构建失败证据时发生异常，已按 Fail-Closed 拒绝使用 build 返修类型。' };
  }
}

/**
 * 读取切片当前待审检查点上全部独立审查员的结构化审查观测（契约 evidence-signals-v1，供 grantSliceRepair 写入返修收敛账本）。
 * Fail-Open：无检查点、非 v3 或宿主转录不可用时返回 unavailable: true 与空列表。
 */
export function collectSliceReviewObservations(bp, phase, slice, { dataDir, appDataDir, now = Date.now() } = {}) {
  const empty = {
    ok: true,
    unavailable: true,
    digestId: '',
    checkpointAt: 0,
    reviewObservations: [],
    latestReviewObservation: null
  };
  try {
    if (!bp?.orchestration || bp.version !== 3 || !slice?.id) return empty;
    const stored = getStateKey(sliceEvidenceKey(bp, slice), { dataDir, now }) || {};
    const cp = stored.checkpoint;
    if (!cp?.digest) return empty;
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return empty;
    const dir = getAntigravityRoot(appDataDir);
    const rootSet = new Set([family.root, ...family.previousRoots]);
    const members = [];
    for (const row of family.rows) {
      try { members.push(readMember(row, dir, bp.workspaceRoot)); }
      catch { if (rootSet.has(row.conversationId)) return empty; }
    }
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const { allowedRoots, allowedRootHashes } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
    const sliceEv = bp.runtime?.sliceEvidence?.[slice.id] || {};
    const disallowedIds = new Set([...(sliceEv.authors || []), ...(sliceEv.repairers || []), ...allowedRootHashes]);
    const disallowedNames = new Set();
    for (const item of (sliceEv.repairAuthorized || [])) {
      if (typeof item === 'string' && item.trim()) {
        if (/^[a-f0-9]{64}$/.test(item)) disallowedIds.add(item);
        else disallowedNames.add(item.trim().toLowerCase());
      }
    }
    for (const att of (bp.runtime?.attempts || [])) {
      if (att?.sliceId === slice.id && ['implement', 'freeze', 'repair'].includes(att.mode)) {
        if (att.memberIdentity) disallowedIds.add(att.memberIdentity);
        if (att.mode === 'repair' && att.memberName) disallowedNames.add(att.memberName.toLowerCase());
      }
    }
    const reviewPolicy = resolveSliceReviewPolicy(bp, phase, slice, roles);
    const scopedFiles = Array.isArray(stored.checkpointScopedFiles) ? stored.checkpointScopedFiles : [];
    const syntheticSnapshot = {
      scopedFiles,
      deletedFiles: stored.checkpointDeletedFiles || [],
      baseHead: stored.checkpointBaseHead || ''
    };
    const collected = collectVerifiedReviewReports({
      members,
      root: family.root,
      allowedRoots,
      allowedRootHashes,
      checkpoint: cp,
      digestId: cp.digest,
      changedSet: new Set(scopedFiles),
      disallowedIds,
      disallowedNames,
      roles,
      snapshot: syntheticSnapshot,
      workspaceRoot: bp.workspaceRoot,
      allowedReviewModels: reviewPolicy.allowedReviewModels
    });
    return {
      ok: true,
      unavailable: false,
      digestId: cp.digest,
      checkpointAt: Number(cp.at || 0),
      reviewObservations: collected.reviewObservations || [],
      latestReviewObservation: collected.latestReviewObservation || null
    };
  } catch {
    return empty;
  }
}

/**
 * 快速检查切片是否存在不可通过继续审改解决的结构性写归属阻塞（归属不明文件 / 未授权成员写入），
 * 供 grant-repair 前置拦截与 acknowledge-writes 合规签认复用。
 * 发生异常、快照失败或根会话转录损坏时一律 Fail-Closed 返回 ok: false，绝不误报“干净无需签认”。
 */
export function inspectSliceStructuralBlockers(bp, phase, slice, { dataDir, appDataDir, match, now = Date.now() } = {}) {
  try {
    if (!bp?.orchestration || bp.version !== 3) return { ok: true, hasStructuralBlocker: false, structuralBlockers: [] };
    const key = sliceEvidenceKey(bp, slice);
    const stored = getStateKey(key, { dataDir, now }) || {};
    const phaseStored = getStateKey(evidenceKey(bp, phase), { dataDir, now });
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const contracts = contractInputs(bp, phase, [slice]);
    if (contracts.error) {
      return { ok: false, error: contracts.error, hasStructuralBlocker: false, structuralBlockers: [] };
    }
    const snapshot = sliceSnapshot(bp, phase, slice, phaseStored, roles, match, contracts);
    if (!snapshot.ok) {
      return { ok: false, error: '切片局部快照不可用：' + slice.id, hasStructuralBlocker: false, structuralBlockers: [] };
    }
    if (!snapshot.scopedFiles?.length) {
      return { ok: true, hasStructuralBlocker: false, structuralBlockers: [], missingWrites: [], unauthorizedWriters: [] };
    }
    const frozenAt = stored.frozenAt || phaseStored?.frozenAt || bp.runtime?.baseline?.frozenAt || bp.createdAt || 0;
    snapshot.frozenAt = frozenAt;
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) {
      return { ok: false, unavailable: true, error: '宿主会话数据库不可用或工作区不匹配，无法核实写入归属', hasStructuralBlocker: false, structuralBlockers: [] };
    }
    const dir = getAntigravityRoot(appDataDir);
    const rootSet = new Set([family.root, ...family.previousRoots]);
    const activeRootLog = join(dir, 'brain', family.root, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (!existsSync(activeRootLog)) {
      return { ok: false, unavailable: true, error: '当前根会话转录尚未落盘，无法核实写入归属', hasStructuralBlocker: false, structuralBlockers: [] };
    }
    const rawMembers = [];
    for (const row of family.rows) {
      try { rawMembers.push(readMember(row, dir, bp.workspaceRoot)); }
      catch {
        if (rootSet.has(row.conversationId)) {
          return { ok: false, error: '根会话转录不可读或已损坏，无法核实写入归属', hasStructuralBlocker: false, structuralBlockers: [] };
        }
      }
    }
    const members = withFileOperations(
      rawMembers,
      snapshot,
      snapshot.scopedFiles
    );
    const { allCoordinators, allowedRootHashes, owns } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
    const sliceAttempts = (bp.runtime?.attempts || []).filter(a => a && a.sliceId === slice.id);
    const authorizedNames = new Set([slice.owner]);
    for (const att of sliceAttempts) {
      if (['implement', 'freeze', 'repair'].includes(att.mode)) {
        if (att.memberName) authorizedNames.add(att.memberName);
        if (att.plannedOwner) authorizedNames.add(att.plannedOwner);
      }
    }
    const matchedWriters = [];
    const unauthorizedWriters = [];
    for (const m of members) {
      if (allowedRootHashes.has(m.id)) continue;
      const isOwner = [...authorizedNames].some(name => owns(m, name, sliceAttempts));
      const wroteInSlice = m.receipts.some(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt) && r.path && match(r.path, slice.writeScopes));
      if (!isOwner && !wroteInSlice) continue;
      if (!isOwner && wroteInSlice) {
        unauthorizedWriters.push({ id: m.id, name: displayName(m.name), member: m });
        continue;
      }
      if (m.receipts.some(r => isWriteReceipt(r) && atOrAfterFrozen(r, snapshot.frozenAt))) {
        matchedWriters.push(m);
      }
    }
    const missingWrites = snapshot.scopedFiles.filter(path => {
      const pk = normPathKey(path);
      return !matchedWriters.some(m => m.receipts.some(r => provesFile(r, pk, snapshot)));
    });
    if (!missingWrites.length && !unauthorizedWriters.length) {
      return { ok: true, hasStructuralBlocker: false, structuralBlockers: [], missingWrites: [], unauthorizedWriters: [] };
    }
    const fileVersions = snapshot.versions || {};
    const unauthorizedTouchedSet = new Set();
    for (const uw of unauthorizedWriters) {
      for (const r of (uw.member?.receipts || [])) {
        if (!isWriteReceipt(r) || !atOrAfterFrozen(r, snapshot.frozenAt) || !r.path) continue;
        const rk = normPathKey(r.path);
        const matchedTarget = snapshot.scopedFiles.find(tf => normPathKey(tf) === rk);
        if (matchedTarget) unauthorizedTouchedSet.add(matchedTarget);
      }
    }
    const boundFiles = [...new Set([...missingWrites, ...unauthorizedTouchedSet])].sort();
    const boundFileVersions = Object.fromEntries(boundFiles.map(p => [p, fileVersions[p] || '']));
    const ownershipSignature = computeWriteOwnershipSignature(
      bp.id,
      slice.id,
      Object.entries(boundFileVersions),
      unauthorizedWriters.map(w => w.id)
    );
    const verifiedAck = findVerifiedWriteAck(allCoordinators, slice.id, ownershipSignature, bp.createdAt || 0, now);
    if (verifiedAck) {
      return {
        ok: true,
        hasStructuralBlocker: false,
        structuralBlockers: [],
        acknowledged: true,
        ownershipSignature,
        missingWrites: missingWrites.map(displayName),
        missingFileVersions: boundFileVersions,
        unauthorizedWriters: unauthorizedWriters.map(w => w.name),
        unauthorizedWriterIds: unauthorizedWriters.map(w => w.id),
        acknowledgedAt: verifiedAck.at
      };
    }
    const structuralBlockers = [
      ...unauthorizedWriters.map(w => `切片 ${slice.id} 存在未获授权成员写入：${w.name}`),
      ...(missingWrites.length ? [`切片 ${slice.id} 存在归属不明的变更文件（${missingWrites.length}）：${missingWrites.slice(0, 5).map(displayName).join('、')}`] : [])
    ];
    return {
      ok: false,
      hasStructuralBlocker: true,
      structuralBlockers,
      ownershipSignature,
      acknowledgePrompt: `确认写入归属 ${slice.id} ${ownershipSignature}`,
      missingWrites: missingWrites.map(displayName),
      unauthorizedWriters: unauthorizedWriters.map(w => w.name),
      unauthorizedWriterIds: unauthorizedWriters.map(w => w.id)
    };
  } catch {
    return { ok: false, error: '核验切片写入归属时发生异常，已按 Fail-Closed 拒绝放行', hasStructuralBlocker: false, structuralBlockers: [] };
  }
}

export function transferBlueprintBaseline(bp, phase, oldHash, options) {
  const stored = getStateKey(evidenceKey({ ...bp, approvalHash: oldHash }, phase), options);
  return stored?.baseline && markStateKey(evidenceKey(bp, phase), { ...stored }, options);
}

export function captureBlueprintBaseline(bp, phase, options) {
  const key = evidenceKey(bp, phase);
  const previous = getStateKey(key, options);
  if (previous?.baseline) return true;
  if (Number(bp?.version || 1) < 2 && phase.stages.freeze.status === 'completed') return false;
  const snapshot = captureBlueprintSnapshot(bp.workspaceRoot);
  if (!snapshot.ok) return false;
  return markStateKey(key, { frozenAt: options.now, baseHead: snapshot.head, baseline: snapshot.files.map(path => [digest(path), snapshot.versions[path]]) }, options);
}

/**
 * 过滤掉在蓝图初始化冻结基线时就已存在且内容哈希完全未变的历史脏文件（如用户自带的未跟踪需求表），
 * 仅保留本次工程期间新增或内容实际发生改动的蓝图范围外文件，供 yield 换脑门禁调用。
 */
export function filterPreExistingBaselineDirtyFiles(bp, dirtyFiles, options = {}) {
  const list = Array.isArray(dirtyFiles) ? dirtyFiles : [];
  if (!list.length || !bp?.workspaceRoot || !Array.isArray(bp?.phases) || !bp.phases.length) return list;
  let earliestStored = null;
  for (const phase of bp.phases) {
    const stored = getStateKey(evidenceKey(bp, phase), options);
    if (!Array.isArray(stored?.baseline)) continue;
    if (!earliestStored || (Number(stored.frozenAt) || Infinity) < (Number(earliestStored.frozenAt) || Infinity)) {
      earliestStored = stored;
    }
  }
  if (!earliestStored || earliestStored.baseline.length === 0) return list;
  const baselineMap = new Map(earliestStored.baseline);
  const snapshot = captureBlueprintSnapshot(bp.workspaceRoot);
  if (!snapshot.ok || !snapshot.versions) return list;
  return list.filter(rel => {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (clean.endsWith('/')) {
      const underDir = (snapshot.files || []).filter(f => f.startsWith(clean));
      if (underDir.length === 0) return true;
      return underDir.some(f => {
        const baseVer = baselineMap.get(digest(f));
        return !baseVer || snapshot.versions[f] !== baseVer;
      });
    }
    const baseVer = baselineMap.get(digest(clean));
    if (!baseVer) return true;
    return snapshot.versions[clean] !== baseVer;
  });
}

/**
 * 切片层局部交付与快照检查（v2）：按切片局部快照存检查点与核实独立审改/验证回执
 */
// 切片局部版本只绑定影响该片的批准定义。替换其他作者不应使所有已审文件重读。
function slicePlanVersion(bp, phase, slice) {
  if (bp.version !== 3) return bp.approvalHash;
  return digest([bp.id, bp.createdAt, bp.goal, bp.nonGoals, bp.orchestration, bp.acceptanceCriteria,
    bp.requirements.filter(r => r.sliceId === slice.id), phase.id, phase.requires, phase.stages.review.invariants,
    phase.stages.review.strategy, phase.stages.review.requireCleanFinalAudit, slice.id, slice.owner, slice.tier,
    slice.kind, slice.writeScopes, slice.inputs, slice.requires, slice.dependsOn, slice.producesContracts, slice.resources, slice.verifyCmd,
    ...(slice.verifyResources?.length ? [slice.verifyResources] : []),
    ...(slice.requireFinalAudit ? ['slice_final'] : []),
    ...(phase.stages.review.finalAuditScope && phase.stages.review.finalAuditScope !== 'slice_and_phase' ? [phase.stages.review.finalAuditScope] : []),
    ...(bp.verification ? [bp.verification.filter(r => r.command === slice.verifyCmd)] : [])]);
}

// 依赖文件只作输入。范围取自批准图而非运行时声明，交回与放行前另查生产方真实验收凭据。
function contractInputs(bp, phase, slices) {
  const graph = collectBlueprintGraph(bp);
  const files = [], producers = new Set();
  for (const slice of slices) {
    const required = [...(slice.requires || []), ...(slice.kind === 'freeze' ? [] : phase.requires || [])];
    for (const req of required) {
      const cid = /^contract:(.+)$/.exec(req)?.[1];
      if (!cid) continue;
      const sources = graph.contractProducers.get(cid) || [];
      const source = sources[0];
      if (sources.length !== 1 || !evaluateCondition(bp, graph, req).satisfied) return { error: `上游契约 ${cid} 未冻结或已失效` };
      if (source.type === 'slice') producers.add(source.id);
      files.push(...source.files);
    }
  }
  return { files, producers };
}

function sliceSnapshot(bp, phase, slice, phaseStored, roles, match, contracts = contractInputs(bp, phase, [slice]), { includeAllLocks = false } = {}) {
  if (contracts.error) return { ok: false, reason: contracts.error };
  const version = slicePlanVersion(bp, phase, slice);
  const commands = slice.verifyCmd ? [slice.verifyCmd] : [];
  return captureScopedBlueprintSnapshot(bp.workspaceRoot, {
    baseHead: phaseStored?.baseHead, scopes: slice.writeScopes,
    inputs: slice.inputs || [],
    contractFiles: contracts.files,
    environment: digest([version, phase.id, slice.id, roles, process.version, process.platform, process.arch]),
    commands,
    approvalHash: version || '',
    coverageRequirements: slice.writeScopes || [],
    includeAllLocks,
    match
  });
}

// 依赖放行不能只看蓝图上的布尔值。本地检查点按工程和批准指纹隔离，复用前核实内容版本。
export function recoverMigratedSlice(before, bp, phase, slice, options) {
  const oldPhase = before.phases.find(p => p.id === phase.id);
  const oldSlice = oldPhase?.stages.build.waves.flatMap(w => w.slices).find(s => s.id === slice.id);
  if (before.version !== 2 || before.orchestration !== bp.orchestration || oldSlice?.status !== 'accepted' ||
      !before.approvalHash || before.runtime.sliceEvidence[slice.id]?.invalidated) return null;
  const roles = loadSettings(options).modules.quotaGuard.modelRouting.roles;
  const base = getStateKey(evidenceKey(before,oldPhase),options);
  const record = getStateKey(sliceEvidenceKey(before,oldSlice), options);
  if (!base?.baseline || !record?.checkpoint) return null;
  const current = sliceSnapshot(bp,phase,slice,base,roles,options.match);
  const old = checkSliceDelivery(before,oldPhase,oldSlice,'replay',options);
  if (!current.ok || !old.ok || old.scopedDigest !== before.runtime.sliceEvidence[slice.id]?.outputDigest) return null;
  if (sliceSnapshot(bp,phase,slice,base,roles,options.match).scopedDigest !== current.scopedDigest) return null;
  const receiptRef = digest([bp.id,slice.id,current.scopedDigest,old.authors,old.reviewers,slice.verifyCmd]);
  const migration = {...old, scopedDigest: current.scopedDigest, receiptRef};
  if (!markStateKey(sliceEvidenceKey(bp,slice), { ...record, receiptRef, migration,
    checkpoint:{...record.checkpoint,digest:current.scopedDigest} },options)) return null;
  return migration;
}

function isAuthorizedPostLandEvolution(bp, phase, slice, record, snapshot, match, { forContract = false } = {}) {
  if (phase?.status !== 'completed' || !snapshot?.ok || snapshot.isFullFallback || typeof match !== 'function') {
    return false;
  }
  // 必须具备分层版本与完整上下文摘要，缺失时严格 Fail-Closed，杜绝借历史兼容分支或环境/索引漂移绕过
  if (!record?.scopedContext || !snapshot.scopedContext || record.scopedContext !== snapshot.scopedContext) {
    return false;
  }
  if (!record?.scopedVersions || typeof record.scopedVersions !== 'object') {
    return false;
  }
  const successorScopes = collectPostLandSuccessorScopes(bp, phase.id);
  if (!successorScopes.length) return false;

  const prevVersions = {
    ...record.scopedVersions,
    ...(record.dependencyVersions && typeof record.dependencyVersions === 'object' ? record.dependencyVersions : {})
  };
  const layered = snapshot.layeredVersions || snapshot.versions || {};
  const curVersions = {};
  for (const f of (snapshot.scopedFiles || [])) {
    curVersions[f] = layered[f];
  }
  for (const f of (snapshot.review?.dependencies || [])) {
    curVersions[f] = layered[f];
  }
  const allKeys = new Set([...Object.keys(prevVersions), ...Object.keys(curVersions)]);
  const changedFiles = [];
  for (const key of allKeys) {
    if (prevVersions[key] !== curVersions[key]) changedFiles.push(key);
  }
  if (!changedFiles.length) return false;
  if (!changedFiles.every((f) => match(f, successorScopes))) return false;

  // 契约消费校验路径下，若演进改动命中了本切片仍标为 frozen 的契约文件，不得静默放行，要求先重新冻结或切换新契约
  if (forContract) {
    const contracts = bp.runtime?.contracts || {};
    for (const cid of (slice.producesContracts || [])) {
      const rec = contracts[cid];
      if (rec?.status === 'frozen' && !rec.invalidated && Array.isArray(rec.files) && rec.files.length > 0) {
        if (changedFiles.some((f) => match(f, rec.files))) return false;
      }
    }
  }
  return true;
}

export function verifyStoredDelivery(bp, { dataDir, now, phaseId, match, sliceIds, forContract = false } = {}) {
  if (bp.version !== 3) return missing('旧工程须先安全迁移');
  const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
  for (const phase of bp.phases) {
    if (phaseId && phase.id !== phaseId) continue;
    if (sliceIds && !phase.stages.build.waves.some(w => w.slices.some(s => sliceIds.has(s.id)))) continue;
    const phaseStored = getStateKey(evidenceKey(bp,phase), {dataDir,now});
    const inFinalReviewRepair = getBlueprintReviewScope(bp) === 'final_only' &&
      !isFinalReviewPhase(bp, phase) &&
      Array.isArray(bp.runtime?.finalReviewRepairedSlices) &&
      bp.runtime.finalReviewRepairedSlices.length > 0 &&
      phase.stages.build.waves.some(w => w.slices.some(s => bp.runtime.finalReviewRepairedSlices.includes(s.id)));
    const phaseLandCheckOk = inFinalReviewRepair
      ? Boolean(bp.runtime?.phaseEvidence?.[phase.id]?.landed)
      : hasLandedPhase(bp, phase);
    if (phase.status === 'completed' && (!phaseLandCheckOk || !phaseStored?.receiptRef ||
        phaseStored.receiptRef !== bp.runtime.phaseEvidence[phase.id].receiptRef)) return missing('阶段落地凭据待核实：' + phase.id);
    for (const slice of phase.stages.build.waves.flatMap(w => w.slices)) {
      if (sliceIds && !sliceIds.has(slice.id)) continue;
      if (!['accepted','completed','skipped'].includes(slice.status)) continue;
      const record = getStateKey(sliceEvidenceKey(bp, slice), {dataDir,now});
      const ev = bp.runtime.sliceEvidence[slice.id];
      if (!hasAcceptedSlice(bp,slice) || !record?.receiptRef || record.receiptRef !== ev.receiptRef || record.checkpoint?.digest !== ev.outputDigest ||
          record.receiptRef !== digest([bp.id, slice.id, ev.outputDigest, ev.authors, ev.reviewers, slice.verifyCmd])) return missing('切片缺少当前批准版本的验收凭据：' + slice.id);
      const snapshot = sliceSnapshot(bp,phase,slice,phaseStored,roles,match);
      if (!snapshot.ok || snapshot.scopedDigest !== ev.outputDigest) {
        // 兼容升级至锁收敛版本前（无 scopedContext）已验收的历史切片凭据：仅当全仓锁旧口径 SHA-256 逐比特精确匹配时放行
        const legacyMatch = !record?.scopedContext && (() => {
          const legacySnap = sliceSnapshot(bp, phase, slice, phaseStored, roles, match, undefined, { includeAllLocks: true });
          return Boolean(legacySnap.ok && legacySnap.scopedDigest === ev.outputDigest);
        })();
        const evolved = !legacyMatch && phase.status === 'completed' && snapshot.ok &&
          isAuthorizedPostLandEvolution(bp, phase, slice, record, snapshot, match, { forContract });
        if (!legacyMatch && !evolved) return missing('切片证据过期，重新交回并复核：' + slice.id);
      }
    }
  }
  return {ok:true};
}

function incrementalPlan(bp, phase, slice, snapshot, checkpoint, previous, options) {
  if (!previous || !checkpoint || !Number.isSafeInteger(checkpoint.repairs) ||
      !Number.isSafeInteger(previous.checkpoint?.repairs) ||
      checkpoint.repairs !== previous.checkpoint.repairs + 1 || !snapshot.ok) return null;
  try {
    const candidate = reviewCandidate(bp, phase, slice, snapshot, checkpoint, previous);
    const plan = compareReview(candidate, previous, checkpoint, snapshot, bp, slice, {
      workspaceRoot: bp.workspaceRoot,
      depGraph: options?.depGraph || null
    });
    if (!plan) return null;
    const excluded = new Set(bp.runtime.sliceEvidence[slice.id]?.repairAuthorized || []);
    const usedReviewers = new Set([
      ...(previous.reviewers || []),
      ...((plan.proofGroups || []).flatMap(g => g?.proof?.reviewers || []))
    ]);
    if ([...usedReviewers].some(id => excluded.has(id))) return null;
    if (candidate.upstream.size && !verifyStoredDelivery(bp, { ...options, sliceIds: candidate.upstream, forContract: true }).ok) return null;
    return plan;
  } catch { return null; }
}

function checkpointReview(bp, phase, slice, snapshot, checkpoint, stored, roles, options) {
  const same = stored.checkpoint?.digest === checkpoint.digest;
  const previous = same ? stored.previousReview : stored.acceptedReview;
  if (!previous || (!same && (stored.receiptRef !== previous.receiptRef || stored.checkpoint.digest !== previous.checkpoint.digest))) return null;
  const plan = incrementalPlan(bp, phase, slice, snapshot, checkpoint, previous, options);
  if (!plan) return null;
  try {
    const family = collectBlueprintFamilyRows(bp, options);
    if (!family) return null;
    const members = family.rows.map(row => readMember(row, getAntigravityRoot(options.appDataDir), bp.workspaceRoot));
    const { allowedRoots, allowedRootHashes } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
    const blocked = bp.runtime.sliceEvidence[slice.id]?.repairAuthorized || [];
    const reviewPolicy = resolveSliceReviewPolicy(bp, phase, slice, roles);
    const context = { members, allowedRoots, allowedRootHashes, roles, snapshot, workspaceRoot: bp.workspaceRoot, disallowedIds: new Set(blocked),
      disallowedNames: new Set(blocked.map(name => name.toLowerCase())) };
    return verifiedPreviousReview(plan, context, reviewPolicy.count, reviewPolicy) ? previous : null;
  } catch { return null; }
}

/**
 * 从上一个待审检查点收割经宿主轨迹核实的分片 PASS 0/0/0 账本条目（自动排除任何同版 FAIL 触及的文件），
 * 供未验收态返修轮次按分片复用未改文件，绝不覆盖或篡改原始回执。
 */
function harvestInReviewLedger(bp, phase, slice, prevStored, roles, { appDataDir, now, match }) {
  const existing = Array.isArray(prevStored?.inReviewLedger) ? prevStored.inReviewLedger : [];
  try {
    const prevCp = prevStored?.checkpoint;
    const prevContext = prevStored?.checkpointReviewContext;
    const prevVersions = prevStored?.checkpointReviewVersions;
    const prevScopedFiles = prevStored?.checkpointScopedFiles;
    if (!prevCp?.digest || !prevContext || !prevVersions || !Array.isArray(prevScopedFiles) || !prevScopedFiles.length) {
      return existing;
    }
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return existing;
    const dir = getAntigravityRoot(appDataDir);
    const rootSet = new Set([family.root, ...family.previousRoots]);
    const members = [];
    for (const row of family.rows) {
      try { members.push(readMember(row, dir, bp.workspaceRoot)); }
      catch { if (rootSet.has(row.conversationId)) return existing; }
    }
    const { allowedRoots, allowedRootHashes } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
    const sliceEv = bp.runtime?.sliceEvidence?.[slice.id] || {};
    const disallowedIds = new Set([...(sliceEv.authors || []), ...(sliceEv.repairers || []), ...allowedRootHashes]);
    const disallowedNames = new Set();
    for (const item of (sliceEv.repairAuthorized || [])) {
      if (typeof item === 'string' && item.trim()) {
        if (/^[a-f0-9]{64}$/.test(item)) disallowedIds.add(item);
        else disallowedNames.add(item.trim().toLowerCase());
      }
    }
    for (const att of (bp.runtime?.attempts || [])) {
      if (att?.sliceId === slice.id && ['implement', 'freeze', 'repair'].includes(att.mode)) {
        if (att.memberIdentity) disallowedIds.add(att.memberIdentity);
        if (att.mode === 'repair' && att.memberName) disallowedNames.add(att.memberName.toLowerCase());
      }
    }
    const reviewPolicy = resolveSliceReviewPolicy(bp, phase, slice, roles);
    const syntheticSnapshot = {
      scopedFiles: prevScopedFiles,
      deletedFiles: prevStored.checkpointDeletedFiles || [],
      baseHead: prevStored.checkpointBaseHead || ''
    };
    const { reports, untargetedFail, failedFileKeys } = collectVerifiedReviewReports({
      members,
      root: family.root,
      allowedRoots,
      allowedRootHashes,
      checkpoint: prevCp,
      digestId: prevCp.digest,
      changedSet: new Set(prevScopedFiles),
      disallowedIds,
      disallowedNames,
      roles,
      snapshot: syntheticSnapshot,
      workspaceRoot: bp.workspaceRoot,
      allowedReviewModels: reviewPolicy.allowedReviewModels,
      allowPartialPass: true
    });

    const scopedKeyToFile = new Map(prevScopedFiles.map(f => [normPathKey(f), f]));
    // 剔除旧账本中在上一检查点被后续独立审查员判 FAIL 的同版本文件（防 D1 PASS -> D2 FAIL -> D3 静默复用 D1）
    const taintedVersionMap = new Map();
    if (untargetedFail) {
      for (const f of prevScopedFiles) {
        if (prevVersions[f]) taintedVersionMap.set(digest(f), prevVersions[f]);
      }
    } else if (failedFileKeys instanceof Set && failedFileKeys.size) {
      for (const pk of failedFileKeys) {
        const orig = scopedKeyToFile.get(pk);
        if (orig && prevVersions[orig]) taintedVersionMap.set(digest(orig), prevVersions[orig]);
      }
    }

    const byKey = new Map();
    for (const item of existing) {
      if (!item?.digest || !item?.reviewerId || !item.files || typeof item.files !== 'object') continue;
      if (taintedVersionMap.size) {
        const cleanedFiles = {};
        const cleanedNames = [];
        for (const [fk, fv] of Object.entries(item.files)) {
          if (taintedVersionMap.get(fk) === fv) continue;
          cleanedFiles[fk] = fv;
        }
        if (!Object.keys(cleanedFiles).length) continue;
        for (const fn of (item.fileNames || [])) {
          if (Object.hasOwn(cleanedFiles, digest(fn))) cleanedNames.push(fn);
        }
        byKey.set(`${item.digest}:${item.reviewerId}`, { ...item, files: cleanedFiles, fileNames: cleanedNames });
      } else {
        byKey.set(`${item.digest}:${item.reviewerId}`, item);
      }
    }
    if (!reports.length) {
      return [...byKey.values()].sort((a, b) => (b.reportAt || 0) - (a.reportAt || 0)).slice(0, 40);
    }

    const highFanoutSnapshot = Object.fromEntries(
      prevScopedFiles.filter(isHighFanoutSharedFile).map(f => [f, prevVersions[f] || ''])
    );
    for (const r of reports) {
      if (r.final) continue;
      const filesObj = {};
      const fileNames = [];
      for (const pk of r.paths) {
        const orig = scopedKeyToFile.get(pk);
        if (!orig) continue;
        const ver = prevVersions[orig];
        if (!ver) continue;
        filesObj[digest(orig)] = ver;
        fileNames.push(orig);
      }
      if (!fileNames.length) continue;
      const entry = {
        digest: prevCp.digest,
        checkpointAt: prevCp.at,
        harvestedAt: now,
        context: prevContext,
        files: filesObj,
        fileNames: fileNames.sort(),
        highFanoutSnapshot,
        prevScopedFiles: [...prevScopedFiles],
        reviewerId: r.id,
        isCoreReviewer: Boolean(r.isCoreReviewer),
        model: r.model || '',
        reportAt: r.at,
        authorsAtHarvest: [...disallowedIds]
      };
      byKey.set(`${entry.digest}:${entry.reviewerId}`, entry);
    }
    return [...byKey.values()].sort((a, b) => (b.reportAt || 0) - (a.reportAt || 0)).slice(0, 40);
  } catch {
    return existing;
  }
}

function resolveSliceReviewPlan(bp, phase, slice, snapshot, checkpoint, stored, roles, options) {
  const acceptedPlan = incrementalPlan(bp, phase, slice, snapshot, checkpoint, stored?.previousReview, options);
  if (acceptedPlan) return acceptedPlan;
  if (!Array.isArray(stored?.inReviewLedger) || !stored.inReviewLedger.length) return null;
  // 与 evaluateSliceEvidence (!requireFinal) 口径保持严格一致：需切片级终审时不输出分片增量复用计划
  if (sliceNeedsFinal(phase, snapshot, checkpoint, slice, stored?.lastAcceptedBaseline || null, getBlueprintReviewScope(bp))) return null;
  const sliceEv = bp.runtime?.sliceEvidence?.[slice.id] || {};
  const disallowedIds = new Set([...(sliceEv.authors || []), ...(sliceEv.repairers || [])]);
  for (const item of (sliceEv.repairAuthorized || [])) {
    if (typeof item === 'string' && /^[a-f0-9]{64}$/.test(item)) disallowedIds.add(item);
  }
  for (const att of (bp.runtime?.attempts || [])) {
    if (att?.sliceId === slice.id && ['implement', 'freeze', 'repair'].includes(att.mode) && att.memberIdentity) {
      disallowedIds.add(att.memberIdentity);
    }
  }
  const reviewPolicy = resolveSliceReviewPolicy(bp, phase, slice, roles);
  const ledgerPlan = buildInReviewLedgerPlan({
    bp,
    phase,
    slice,
    snapshot,
    checkpoint,
    ledger: stored.inReviewLedger,
    disallowedIds,
    requireCoreCoverage: reviewPolicy.requireCoreCoverage,
    requiredCount: reviewPolicy.count,
    workspaceRoot: bp.workspaceRoot,
    depGraph: options?.depGraph || null
  });
  if (!ledgerPlan) return null;
  if (ledgerPlan.upstream?.size && !verifyStoredDelivery(bp, { ...options, sliceIds: ledgerPlan.upstream, forContract: true }).ok) {
    return null;
  }
  return {
    ...ledgerPlan,
    knownSliceDigests: [...new Set([
      checkpoint.digest,
      ...(stored.inReviewLedger || []).map(e => e?.digest).filter(Boolean)
    ])]
  };
}

// 只读待审切片，实际核验仍以 accept 重采的工作树和宿主回执为准。每片需同步读取 Git，不用于逐工具热路径。
export function readIncrementalReview(bp, { dataDir, appDataDir, now = Date.now(), match, depGraph = null } = {}) {
  const lines = [], items = [];
  if (bp?.version !== 3 || !bp.orchestration) return { lines, items };
  const options = { dataDir, appDataDir, now, match, depGraph };
  let roles;
  for (const phase of bp.phases || []) {
    for (const slice of phase.stages.build.waves.flatMap(w => w.slices)) {
      if (slice.status !== 'in_review') continue;
      if (!sliceRequiresReview(bp, slice)) continue;
      let snapshot = { ok: false }, checkpoint, plan, acceptedBaseline = null, convergeMode = '';
      try {
        roles ??= loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
        const stored = getStateKey(sliceEvidenceKey(bp, slice), options);
        const base = getStateKey(evidenceKey(bp, phase), options);
        snapshot = sliceSnapshot(bp, phase, slice, base, roles, match);
        const ev = bp.runtime?.sliceEvidence?.[slice.id];
        if (ev?.convergeMode === 'critical_only') {
          const liveUnlocks = resolveVerifiedRepairUnlocks(bp, slice.id, { appDataDir, now, recordedSignatures: ev.repairUnlockSignatures || [] });
          convergeMode = liveUnlocks.verified ? liveUnlocks.convergeMode : '';
        }
        if (base?.baseline && !ev?.invalidated && ev?.outputDigest === stored?.checkpoint?.digest) {
          checkpoint = stored?.checkpoint;
          plan = resolveSliceReviewPlan(bp, phase, slice, snapshot, checkpoint, stored, roles, options);
          acceptedBaseline = plan?.previous || stored?.lastAcceptedBaseline || null;
        }
      } catch { /* 不能核实则不提示任何复用项。 */ }
      const { line, item } = describeReview(phase, slice, snapshot, checkpoint, plan, acceptedBaseline, { convergeMode, reviewScope: getBlueprintReviewScope(bp) });
      lines.push(line);
      items.push(item);
    }
  }
  return { lines, items };
}

/**
 * 核实阶段是否已通过合法流程在私密 dataDir 建立过阶段级终审检查点（防工作区手改 JSON 伪造 review.status 骗取返修余量），
 * 并返回首次建立阶段终审检查点的锚定时间戳 firstCheckpointAt（用于兼容旧版未记录 repairStage 的历史账本归类）。
 */
export function getVerifiedPhaseReviewCheckpoint(bp, phase, { dataDir, now = Date.now() } = {}) {
  if (!bp || !phase?.id) return { verified: false, checkpointAt: 0 };
  const phaseStored = getStateKey(evidenceKey(bp, phase), { dataDir, now });
  const verified = Boolean(phaseStored?.checkpoint?.digest);
  const checkpointAt = verified
    ? (Number(phaseStored?.firstCheckpointAt || phaseStored?.checkpoint?.at || 0) || 0)
    : 0;
  return { verified, checkpointAt };
}

export function hasVerifiedPhaseReviewCheckpoint(bp, phase, { dataDir, now = Date.now() } = {}) {
  return getVerifiedPhaseReviewCheckpoint(bp, phase, { dataDir, now }).verified;
}

/**
 * 授修放权前（工作树仍处于待审检查点未改动时），仅在旧版检查点**缺失** checkpointReviewContext 且当前快照
 * scopedDigest 与已存检查点逐比特一致时，通过带文件锁的原子 updateStateKey 补写缺失上下文；
 * 严禁覆写已存在的非空 checkpointReviewContext（防旧规范 V1 下的 PASS 被冒充新版上下文 V2 复用）。
 */
export function refreshSliceReviewContextBeforeRepair(bp, phase, slice, { dataDir, now = Date.now(), match } = {}) {
  try {
    if (bp?.version !== 3 || !bp.orchestration || !slice?.id || typeof match !== 'function') return false;
    const key = sliceEvidenceKey(bp, slice);
    const stored = getStateKey(key, { dataDir, now });
    const phaseStored = getStateKey(evidenceKey(bp, phase), { dataDir, now });
    if (!stored?.checkpoint?.digest || stored.checkpointReviewContext || !phaseStored?.baseline) return false;
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const snapshot = sliceSnapshot(bp, phase, slice, phaseStored, roles, match);
    if (!snapshot.ok || snapshot.scopedDigest !== stored.checkpoint.digest) return false;
    const ctxNow = computeReviewContext(bp, phase, slice, snapshot);
    if (!ctxNow?.context) return false;
    return Boolean(updateStateKey(key, (latest) => {
      if (!latest?.checkpoint?.digest || latest.checkpointReviewContext) return null;
      if (latest.checkpoint.digest !== snapshot.scopedDigest || latest.checkpoint.at !== stored.checkpoint.at) return null;
      return {
        ...latest,
        checkpointReviewContext: ctxNow.context,
        checkpointReviewVersions: snapshot.review?.versions || latest.checkpointReviewVersions || {},
        checkpointScopedFiles: snapshot.scopedFiles || latest.checkpointScopedFiles || [],
        checkpointDeletedFiles: snapshot.deletedFiles || latest.checkpointDeletedFiles || [],
        checkpointBaseHead: snapshot.baseHead || latest.checkpointBaseHead || ''
      };
    }, { dataDir, now }));
  } catch {
    return false;
  }
}

export function checkSliceDelivery(bp, phase, slice, stage, { dataDir, appDataDir, match, now, forceRefresh = false, depGraph = null }) {
  try {
    const root = bp.activeConversationId;
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const key = sliceEvidenceKey(bp, slice);
    const stored = getStateKey(key, { dataDir, now }) || {};
    const phaseStored = getStateKey(evidenceKey(bp, phase), { dataDir, now });
    const contracts = contractInputs(bp, phase, [slice]);
    if (contracts.error) return missing(contracts.error);
    if (bp.version === 3 && contracts.producers.size) {
      const upstream = verifyStoredDelivery(bp, { dataDir, now, match, sliceIds: contracts.producers, forContract: true });
      if (!upstream.ok) return upstream;
    }
    const snapshot = sliceSnapshot(bp, phase, slice, phaseStored, roles, match, contracts);
    if (!snapshot.ok) return missing('切片局部快照不可用：' + slice.id);

    const frozenAt = stored.frozenAt || phaseStored?.frozenAt || bp.runtime?.baseline?.frozenAt || bp.createdAt || 0;
    snapshot.frozenAt = frozenAt;

    if (stage === 'checkpoint') {
      const prevCp = stored.checkpoint;
      const sliceRule = bp.verification?.find(r => r.command === slice.verifyCmd);
      const stamp = sliceRule ? verificationRuleStamp(bp, sliceRule, roles, { match }) : '';
      const verificationStamps = stamp ? { [slice.verifyCmd]: stamp } : {};
      const sameCp = !forceRefresh && prevCp?.digest === snapshot.scopedDigest && (stored.verificationStamp || '') === stamp;
      const nextCp = sameCp
        ? prevCp
        : { digest: snapshot.scopedDigest, at: now, repairs: prevCp ? prevCp.repairs + 1 : 0 };
      const previousReview = !forceRefresh && phaseStored?.baseline && bp.version === 3
        ? checkpointReview(bp, phase, slice, snapshot, nextCp, stored, roles, { dataDir, appDataDir, now, match, depGraph }) : null;
      // 独立保留最近一次已验收基线（含经分片账本验收的切片），供后续 post-accept 返修区分已验收态与未验收态。
      const lastAcceptedBaseline = !forceRefresh && phaseStored?.baseline && bp.version === 3
        ? (sameCp
            ? (stored.lastAcceptedBaseline || null)
            : (stored.acceptedReview &&
               stored.receiptRef === stored.acceptedReview.receiptRef &&
               stored.checkpoint?.digest === stored.acceptedReview.checkpoint?.digest
                ? {
                    checkpoint: stored.acceptedReview.checkpoint,
                    acceptedAt: stored.acceptedReview.acceptedAt,
                    receiptRef: stored.acceptedReview.receiptRef
                  }
                : (stored.lastAcceptedBaseline &&
                   stored.receiptRef === stored.lastAcceptedBaseline.receiptRef &&
                   stored.checkpoint?.digest === stored.lastAcceptedBaseline.checkpoint?.digest
                    ? stored.lastAcceptedBaseline
                    : null)))
        : null;
      // 收割上一检查点中已完整通过的分片 PASS 账本，供返修轮次按分片复用
      const inReviewLedger = !forceRefresh && phaseStored?.baseline && bp.version === 3
        ? (sameCp
            ? (stored.inReviewLedger || [])
            : harvestInReviewLedger(bp, phase, slice, stored, roles, { appDataDir, now, match }))
        : [];
      const ctxNow = bp.version === 3 ? computeReviewContext(bp, phase, slice, snapshot) : null;
      if (!markStateKey(key, {
        frozenAt,
        checkpoint: nextCp,
        previousReview,
        lastAcceptedBaseline,
        inReviewLedger,
        checkpointReviewContext: ctxNow?.context || '',
        checkpointReviewVersions: snapshot.review?.versions || {},
        checkpointScopedFiles: snapshot.scopedFiles || [],
        checkpointDeletedFiles: snapshot.deletedFiles || [],
        checkpointBaseHead: snapshot.baseHead || '',
        verificationStamp: stamp,
        verificationStamps
      }, { dataDir, now })) {
        return missing('无法保存切片局部审查快照');
      }
      return {
        ok: true,
        scopedDigest: snapshot.scopedDigest,
        checkpoint: nextCp,
        inputVersions: snapshot.inputVersions,
        scopedFiles: snapshot.scopedFiles
      };
    }

    const checkpoint = stored.checkpoint;
    if (stage === 'accept' && stored.migration && checkpoint?.digest === snapshot.scopedDigest &&
        stored.migration.receiptRef === stored.receiptRef && stored.migration.scopedDigest === snapshot.scopedDigest) return stored.migration;
    if (!checkpoint || checkpoint.digest !== snapshot.scopedDigest) {
      return missing(`切片 ${slice.id} 局部变更已变化，请重新生成切片快照并复核`);
    }

    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return missing('宿主会话、项目或工作区不一致');
    const members = family.rows.map(row => readMember(row, getAntigravityRoot(appDataDir), bp.workspaceRoot));
    const sliceEv = bp.runtime?.sliceEvidence?.[slice.id];
    const reviewPlan = phaseStored?.baseline && !sliceEv?.invalidated && sliceEv?.outputDigest === checkpoint.digest
      ? resolveSliceReviewPlan(bp, phase, slice, snapshot, checkpoint, stored, roles, { dataDir, now, match, depGraph }) : null;
    const acceptedBaseline = reviewPlan?.previous || (!sliceEv?.invalidated ? stored.lastAcceptedBaseline : null) || null;
    const verification = verificationContext(bp, members, roles, stored, { dataDir, now, match }, [slice.verifyCmd]);
    const proof = evaluateSliceEvidence({
      bp,
      verification,
      slice,
      phase,
      members,
      root: family.root,
      previousRoots: family.previousRoots,
      roles,
      snapshot,
      checkpoint,
      attempts: bp.runtime?.attempts || [],
      repairAuthorized: sliceEv?.repairAuthorized || [],
      match,
      workspaceRoot: bp.workspaceRoot,
      reviewPlan,
      depGraph,
      requireFinal: sliceNeedsFinal(phase, snapshot, checkpoint, slice, acceptedBaseline, getBlueprintReviewScope(bp)),
      now
    });
    if (stage === 'preflight') {
      const diffAnchors = captureReviewDiffAnchors(
        bp.workspaceRoot,
        reviewPlan?.required || snapshot.scopedFiles || [],
        { baseHead: snapshot.baseHead }
      );
      const { allCoordinators } = resolveMemberIdentityMatcher(members, family.root, family.previousRoots);
      const minAt = (Number(bp.createdAt) || 0) - 999;
      const liveUnlock = evaluateRepairUnlocksFromCoordinators(allCoordinators, slice.id, {
        minAt,
        now,
        recordedSignatures: sliceEv?.repairUnlockSignatures || []
      });
      const { line, item } = describeReview(phase, slice, snapshot, checkpoint, reviewPlan, acceptedBaseline, {
        diffAnchors,
        convergeMode: liveUnlock.convergeMode,
        reviewScope: getBlueprintReviewScope(bp)
      });
      const initialVerified = proof.ok || proof.initialVerified === true;
      const summary = !sliceRequiresReview(bp, slice)
        ? `切片 ${item.sliceId} 在 reviewScope=final_only 下免逐片独立审查（汇总至最终阶段分片正交总审），核实写归属与主规划机检后即可 accepted。`
        : (initialVerified ? `切片 ${item.sliceId} 的独立复核已核实，无需重复派初审。` : line);
      return {
        ...(proof.ok ? { ok: true, reviewObservations: proof.reviewObservations || [], latestReviewObservation: proof.latestReviewObservation || null } : proof),
        review: { ...item, initialVerified },
        summary,
        verifyCmd: slice.verifyCmd,
        reusedFrom: verification.reusable.get(slice.verifyCmd)?.source,
        requiresCommandRevision: onlyInspection(slice.verifyCmd)
      };
    }
    if (!proof.ok) return proof;
    proof.receiptRef = digest([bp.id, slice.id, proof.scopedDigest, proof.authors, proof.reviewers, slice.verifyCmd]);
    if (stage === 'accept' && bp.version === 3) {
      const candidate = reviewCandidate(bp, phase, slice, snapshot, checkpoint, acceptedBaseline);
      const acceptedReview = (candidate && !proof.usedLedger) ? buildAcceptedReviewRecord({
        checkpoint,
        acceptedAt: now,
        receiptRef: proof.receiptRef,
        authors: proof.authors,
        reviewers: proof.reviewers,
        candidate,
        reviewPlan: proof.usedIncremental ? reviewPlan : null,
        scopedFiles: snapshot.scopedFiles
      }) : null;
      const acceptedBaselineRecord = {
        checkpoint,
        acceptedAt: now,
        receiptRef: proof.receiptRef
      };
      const updatedLedger = harvestInReviewLedger(bp, phase, slice, stored, roles, { appDataDir, now, match });
      const issued = verification.issued.get(slice.verifyCmd);
      const layered = snapshot.layeredVersions || snapshot.versions || {};
      const scopedVersions = Object.fromEntries((snapshot.scopedFiles || []).map(f => [f, layered[f]]));
      const dependencyVersions = Object.fromEntries((snapshot.review?.dependencies || []).map(f => [f, layered[f]]));
      if (!markStateKey(key, { ...stored, receiptRef: proof.receiptRef, writerTiers: proof.writerTiers, acceptedReview,
        lastAcceptedBaseline: acceptedBaselineRecord,
        inReviewLedger: updatedLedger,
        scopedContext: snapshot.scopedContext || '', scopedVersions, dependencyVersions,
        verification: issued ? { ...issued, receiptRef: proof.receiptRef } : null }, { dataDir, now })) {
        return missing('切片凭据未写入');
      }
    }
    return proof;
  } catch {
    return missing('切片验收证据不可读，保留状态并重新核对');
  }
}

export function checkBlueprintDelivery(bp, phase, stage, { dataDir, appDataDir, match, now, depGraph = null }) {
  try {
    const key = evidenceKey(bp, phase);
    const stored = getStateKey(key, { dataDir, now });
    const family = collectBlueprintFamilyRows(bp, { appDataDir });
    if (!family) return missing('宿主会话、项目或工作区不一致');
    const roles = loadSettings({ dataDir }).modules.quotaGuard.modelRouting.roles;
    const phaseSlices = phase.stages.build.waves.flatMap(w => w.slices);
    const isV2 = Number(bp?.version || 1) >= 2;
    const reviewScope = getBlueprintReviewScope(bp);
    const skipPhaseReview = reviewScope === 'final_only' && !isFinalReviewPhase(bp, phase);
    const isFinalOnlySummaryPhase = reviewScope === 'final_only' && isFinalReviewPhase(bp, phase) && (bp.phases || []).length > 1;
    const allProjectSlices = isFinalOnlySummaryPhase
      ? (bp.phases || []).flatMap(p => (p.stages?.build?.waves || []).flatMap(w => w.slices || []))
      : phaseSlices;
    const repairedInFinalIds = new Set(Array.isArray(bp.runtime?.finalReviewRepairedSlices) ? bp.runtime.finalReviewRepairedSlices : []);
    const repairedAndDownstreamIds = new Set(repairedInFinalIds);
    const affectedPriorPhaseIds = new Set();
    if (isFinalOnlySummaryPhase && repairedInFinalIds.size > 0) {
      for (const sid of repairedInFinalIds) {
        try {
          const imp = computeDownstreamInvalidation(bp, { changedSliceId: sid });
          for (const dsid of (imp?.affectedSliceIds || [])) repairedAndDownstreamIds.add(dsid);
        } catch { /* ignore */ }
      }
      for (const p of (bp.phases || [])) {
        if (p.id === phase.id) continue;
        if ((p.stages?.build?.waves || []).some(w => (w.slices || []).some(s => repairedAndDownstreamIds.has(s.id)))) {
          affectedPriorPhaseIds.add(p.id);
        }
      }
    }
    const extraRegressionCommands = isFinalOnlySummaryPhase && affectedPriorPhaseIds.size > 0
      ? [...new Set((bp.phases || []).filter(p => affectedPriorPhaseIds.has(p.id)).map(p => p.stages?.land?.regressionCmd).filter(Boolean))]
      : [];
    const verifyCommandSlices = isFinalOnlySummaryPhase
      ? [...phaseSlices, ...allProjectSlices.filter(s => repairedAndDownstreamIds.has(s.id) && !phaseSlices.some(ps => ps.id === s.id))]
      : (skipPhaseReview ? [] : phaseSlices);
    const acceptancePhaseIds = new Set([phase.id, ...affectedPriorPhaseIds]);
    // 与 evaluateAcceptanceRequirements 同源展开 dependsOn 传递闭包，避免跨阶段返修时漏采前序依赖要求的命令回执
    const requiredReqIdsByScope = (scopeFilter) => {
      const scopedReqs = (bp.requirements || []).filter(r => r && acceptancePhaseIds.has(r.phaseId) && (!scopeFilter || r.scope === scopeFilter));
      const reqById = new Map(scopedReqs.map(r => [r.id, r]));
      const selected = new Set();
      for (const r of scopedReqs) {
        if (r.phaseId === phase.id || !r.sliceId || repairedAndDownstreamIds.has(r.sliceId)) {
          selected.add(r.id);
        }
      }
      const queue = [...selected];
      while (queue.length > 0) {
        const curReq = reqById.get(queue.pop());
        for (const depId of (Array.isArray(curReq?.dependsOn) ? curReq.dependsOn : [])) {
          if (reqById.has(depId) && !selected.has(depId)) {
            selected.add(depId);
            queue.push(depId);
          }
        }
      }
      return selected;
    };
    const localRequiredIds = requiredReqIdsByScope('local');
    const allStageRequiredIds = requiredReqIdsByScope(stage === 'production' ? 'production' : 'local');
    const commands = [...new Set(verifyCommandSlices.map(s => s.verifyCmd).concat(phase.stages.land.regressionCmd, extraRegressionCommands,
      (bp.requirements || []).filter(r => localRequiredIds.has(r.id)).map(r => r.command)))];
    const otherPhases = isV2 ? (bp.phases || []).filter(p => p.id !== phase.id) : [];
    const otherUnfinishedPhases = otherPhases.filter(p => p.status !== 'completed' && p.status !== 'skipped');
    const useScopedPhaseSnapshot = isV2 && otherPhases.length > 0 && !isFinalOnlySummaryPhase;
    const phaseScopes = isFinalOnlySummaryPhase
      ? (bp.phases || []).flatMap(p => [
          ...(p.stages?.freeze?.sharedFiles || []),
          ...(p.stages?.build?.waves || []).flatMap(w => (w.slices || []).flatMap(s => s.writeScopes || []))
        ])
      : [
          ...(phase.stages.freeze?.sharedFiles || []),
          ...phaseSlices.flatMap(s => s.writeScopes || [])
        ];
    const envDigest = digest([bp.approvalHash, phase.id, roles, process.version, process.platform, process.arch, ...(isFinalOnlySummaryPhase ? ['final_only_agg'] : [])]);
    // final_only 最终聚合总审以工程最早冻结基线为准，确保 P1–Pn 全部业务代码变更都被纳入最终总审范围
    let baselineSource = stored;
    if (isFinalOnlySummaryPhase) {
      for (const p of (bp.phases || [])) {
        const pStored = getStateKey(evidenceKey(bp, p), { dataDir, now });
        if (Array.isArray(pStored?.baseline)) {
          if (!baselineSource?.baseline || (pStored.frozenAt || Infinity) < (baselineSource.frozenAt || Infinity)) {
            baselineSource = pStored;
          }
        }
      }
    }
    let snapshot;
    if (useScopedPhaseSnapshot || isFinalOnlySummaryPhase) {
      const targetSlicesForInputs = isFinalOnlySummaryPhase ? allProjectSlices : phaseSlices;
      const phaseInputs = targetSlicesForInputs.flatMap(s => s.inputs || []);
      const inputs = isFinalOnlySummaryPhase ? { files: [], producers: new Set() } : contractInputs(bp, phase, phaseSlices);
      if (inputs.error) return missing(inputs.error);
      const upstreamIds = new Set([...inputs.producers].filter(id => !phaseSlices.some(s => s.id === id)));
      if (bp.version === 3 && upstreamIds.size) {
        const upstream = verifyStoredDelivery(bp, { dataDir, now, match, sliceIds: upstreamIds, forContract: true });
        if (!upstream.ok) return upstream;
      }
      snapshot = captureScopedBlueprintSnapshot(bp.workspaceRoot, {
        baseHead: baselineSource?.baseHead, scopes: phaseScopes,
        inputs: phaseInputs,
        contractFiles: inputs.files,
        environment: envDigest,
        commands,
        approvalHash: bp.approvalHash || '',
        coverageRequirements: phaseScopes,
        match
      });
    } else {
      snapshot = captureBlueprintSnapshot(bp.workspaceRoot, { environment: envDigest, commands, baseHead: baselineSource?.baseHead });
    }
    if (!snapshot.ok) return missing('工作树或环境指纹不可用');
    if (!Array.isArray(baselineSource?.baseline)) return missing('缺少冻结时的工作树基线');
    const baseline = new Map(baselineSource.baseline);
    if ((!useScopedPhaseSnapshot && !isFinalOnlySummaryPhase) || snapshot.isFullFallback) {
      const current = new Set(snapshot.files.map(path => digest(path)));
      if ([...baseline.keys()].some(hash => !current.has(hash))) return missing('原有改动消失，请先核对合流状态');
    }
    if (!useScopedPhaseSnapshot && !isFinalOnlySummaryPhase) {
      snapshot.files = snapshot.files.filter(path => baseline.get(digest(path)) !== snapshot.versions[path]);
    } else {
      const candidateFiles = Array.isArray(snapshot.scopedFiles) ? snapshot.scopedFiles : snapshot.files;
      snapshot.files = candidateFiles.filter(path => baseline.get(digest(path)) !== snapshot.versions[path]);
      // 最终阶段收口时，核实工作区无超出全部蓝图阶段范围的游离未归属改动
      if (stage === 'land' && otherUnfinishedPhases.length === 0 && Array.isArray(snapshot.unrelatedChangedFiles) && snapshot.unrelatedChangedFiles.length > 0) {
        const allBlueprintScopes = (bp.phases || []).flatMap(p => [
          ...(p.stages?.freeze?.sharedFiles || []),
          ...(p.stages?.build?.waves || []).flatMap(w => (w.slices || []).flatMap(s => s.writeScopes || []))
        ]);
        const rogue = snapshot.unrelatedChangedFiles.filter(f => !baseline.has(digest(f)) && !match(f, allBlueprintScopes));
        if (rogue.length > 0) {
          return missing(`存在超出全部蓝图阶段范围的未归属变更：${rogue.slice(0, 4).join('、')}`);
        }
      }
    }
    snapshot.lineCount = snapshot.files.reduce((n, file) => n + (snapshot.lineCounts[file] ?? 501), 0);
    snapshot.frozenAt = baselineSource.frozenAt;
    snapshot.accepted = bp.envCheck.userAcceptedDegradation;
    const checkpoint = stored?.checkpoint;
    if (stage === 'checkpoint') {
      const matchedRules = (bp.verification || []).filter(r => commands.includes(r.command));
      const verificationStamps = {};
      for (const r of matchedRules) {
        const rs = verificationRuleStamp(bp, r, roles, { match });
        if (rs) verificationStamps[r.command] = rs;
      }
      const stamp = matchedRules.length ? combineVerificationStamps(matchedRules, verificationStamps) : '';
      if (checkpoint?.digest !== snapshot.digest || (stored?.verificationStamp || '') !== stamp) {
        let cpAt = now;
        if (skipPhaseReview) {
          let maxSliceSnapshotAt = Number(baselineSource.frozenAt || 0) || 0;
          const accountedFiles = new Map();
          for (const s of phaseSlices) {
            const sStored = getStateKey(sliceEvidenceKey(bp, s), { dataDir, now });
            const sEv = bp.runtime?.sliceEvidence?.[s.id];
            const sAt = Number(sStored?.checkpoint?.at || sEv?.checkedAt || 0) || 0;
            if (sAt > maxSliceSnapshotAt) maxSliceSnapshotAt = sAt;
            if (sStored?.receiptRef && sStored.receiptRef === sEv?.receiptRef && !sEv?.invalidated && sStored.checkpointReviewVersions) {
              for (const [fp, ver] of Object.entries(sStored.checkpointReviewVersions)) {
                if (ver) accountedFiles.set(fp, ver);
              }
            }
          }
          const allFilesAccounted = snapshot.files.every(fp => {
            const ver = accountedFiles.get(fp);
            return Boolean(ver && snapshot.review?.versions?.[fp] === ver);
          });
          if (allFilesAccounted && maxSliceSnapshotAt > 0 && maxSliceSnapshotAt <= now) cpAt = maxSliceSnapshotAt;
        }
        const firstCheckpointAt = Number(stored?.firstCheckpointAt || checkpoint?.at || cpAt) || cpAt;
        phase.checkpoint = { digest: snapshot.digest, at: cpAt, firstAt: firstCheckpointAt, repairs: checkpoint ? checkpoint.repairs + 1 : 0 };
        if (!markStateKey(key, { ...(stored || {}), receiptRef: '', checkpoint: phase.checkpoint, firstCheckpointAt, verificationStamp: stamp, verificationStamps }, { dataDir, now })) return missing('无法保存审查快照');
        phase.stages.review.cleanZero = false;
        phase.stages.verify.status = 'pending';
        phase.stages.verify.evidence = '';
      } else phase.checkpoint = checkpoint;
      return { ok: true };
    }
    if (!checkpoint || checkpoint.digest !== phase.checkpoint?.digest || checkpoint.at !== phase.checkpoint.at) return missing('执行板与本机验收快照不一致');
    const members = family.rows.map(row => readMember(row, getAntigravityRoot(appDataDir), bp.workspaceRoot));
    const auditSliceIds = new Set(allProjectSlices.map(s => s.id));
    const repairAuthorized = [];
    for (const sid of auditSliceIds) {
      const list = bp.runtime?.sliceEvidence?.[sid]?.repairAuthorized;
      if (Array.isArray(list)) repairAuthorized.push(...list);
    }
    const phaseAttempts = (bp.runtime?.attempts || []).filter(a => a && auditSliceIds.has(a.sliceId));
    // final_only 最终总审仅在切片审查强度（人数与核心模型覆盖）不低于最终阶段且未触发任何 L1 全量终审条件时复用未变文件
    const preReviewedFileKeys = new Set();
    const finalAuditWillTrigger = Boolean(
      phase.stages.review.requireCleanFinalAudit ||
      (checkpoint.repairs || 0) >= 2 ||
      snapshot.files.length > 35 ||
      snapshot.lineCount > 500
    );
    if (isFinalOnlySummaryPhase && !finalAuditWillTrigger) {
      const phaseReviewPolicy = resolvePhaseReviewPolicy(phase, roles);
      for (const p of (bp.phases || [])) {
        for (const w of (p.stages?.build?.waves || [])) {
          for (const s of (w.slices || [])) {
            if (!sliceRequiresReview(bp, s)) continue;
            const sPolicy = resolveSliceReviewPolicy(bp, p, s, roles);
            if (sPolicy.count < phaseReviewPolicy.count) continue;
            if (phaseReviewPolicy.requireCoreCoverage && !sPolicy.requireCoreCoverage) continue;
            const sStored = getStateKey(sliceEvidenceKey(bp, s), { dataDir, now });
            const sEv = bp.runtime?.sliceEvidence?.[s.id];
            if (!sStored?.receiptRef || sStored.receiptRef !== sEv?.receiptRef || sEv?.invalidated) continue;
            const revVers = sStored.checkpointReviewVersions || {};
            for (const [fp, ver] of Object.entries(revVers)) {
              if (ver && snapshot.review?.versions?.[fp] === ver) {
                preReviewedFileKeys.add(normPathKey(fp));
              }
            }
          }
        }
      }
    }
    const otherPhaseMemberNames = new Set();
    if (isV2 && otherUnfinishedPhases.length > 0 && !isFinalOnlySummaryPhase) {
      const otherPhaseIds = new Set(otherUnfinishedPhases.map(p => p.id));
      for (const op of otherUnfinishedPhases) {
        for (const w of (op.stages?.build?.waves || [])) {
          for (const s of (w.slices || [])) {
            if (s.owner) otherPhaseMemberNames.add(String(s.owner).toLowerCase());
          }
        }
      }
      for (const att of (bp.runtime?.attempts || [])) {
        if (att && otherPhaseIds.has(att.phaseId)) {
          if (att.memberName) otherPhaseMemberNames.add(String(att.memberName).toLowerCase());
          if (att.plannedOwner) otherPhaseMemberNames.add(String(att.plannedOwner).toLowerCase());
        }
      }
    }
    const verification = verificationContext(bp, members, roles, stored || {}, { dataDir, now, match }, commands);
    const proof = evaluateBlueprintEvidence({
      bp,
      verification, phase, members, root: family.root, previousRoots: family.previousRoots, roles, snapshot, checkpoint, stage: stage === 'production' ? 'verify' : stage, match, workspaceRoot: bp.workspaceRoot,
      repairAuthorized, attempts: phaseAttempts, otherPhaseMemberNames, phaseScopes,
      skipPhaseReview,
      allAuditSlices: allProjectSlices,
      verifyCommandSlices,
      extraRegressionCommands,
      preReviewedFileKeys,
      depGraph,
      now
    });
    if (!proof.ok || stage === 'review' || bp.version !== 3) return proof;
    const allowed = new Set([family.root, ...family.previousRoots].map(digest));
    const roots = members.filter(m => allowed.has(m.id));
    const requiredCommands = new Set((bp.requirements || []).filter(r => allStageRequiredIds.has(r.id)).map(r => r.command));
    const receipts = roots.flatMap(m => verificationReceipts(m, requiredCommands, checkpoint)).filter(r => r.at >= checkpoint.at);
    proof.reused = [...verification.reusable.values()].map(v => v.source);
    // 仅相同的本地测试入口复用原件；结构化报告摘要、业务断言、用户签认仍在当前候选逐项验真。
    if (stage !== 'production') for (const [cmd, item] of verification.reusable) {
      if (requiredCommands.has(cmd) && item.receipt.reportDigest && !receipts.some(r => r.command === cmd)) receipts.push(item.receipt);
    }
    const acceptanceGaps = [];
    const acceptanceItems = [];
    for (const accPid of acceptancePhaseIds) {
      const accRes = evaluateAcceptanceRequirements(bp, { phaseId: accPid, workspaceRoot: bp.workspaceRoot,
        onlySliceIds: accPid === phase.id ? null : repairedAndDownstreamIds,
        candidateDigest: snapshot.digest, receipts, authorIds: proof.authors,
        signoffs: roots.flatMap(m => m.signoffs), authorizations: roots.flatMap(m => m.authorizations),
        scope: stage === 'production' ? 'production' : 'local' });
      acceptanceItems.push(...accRes.items);
      if (!accRes.ok) acceptanceGaps.push(...accRes.gaps);
    }
    const acceptance = { ok: acceptanceGaps.length === 0, items: acceptanceItems, gaps: acceptanceGaps };
    if (!acceptance.ok) return { ...missing(acceptance.gaps.join('；')), acceptance };
    proof.checks = acceptance.items;
    proof.receiptRef = digest([bp.id, phase.id, snapshot.digest, proof.authors, proof.reviewers, proof.checks]);
    if (stage === 'land') {
      if (phase.status === 'completed') {
        if (!stored.receiptRef || stored.receiptRef !== proof.receiptRef || stored.receiptRef !== bp.runtime.phaseEvidence[phase.id]?.receiptRef) return missing('原阶段交付凭据缺失或已过期，不能重新签发');
      } else if (!markStateKey(key, { ...stored, receiptRef: proof.receiptRef }, {dataDir, now})) return missing('阶段凭据未写入');
    }
    return proof;
  } catch {
    return missing('宿主轨迹或验收证据不可读，保留计划并重新核对');
  }
}
