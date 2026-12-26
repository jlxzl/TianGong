/**
 * 天工（TianGong）Swarm 全链路 5 段式施工蓝图确定性 CLI（打包至 dist/blueprint-cli.mjs）
 *
 * 子命令：
 * - init         读取蓝图 JSON（--file / --stdin）或参数，体检落盘 .tiangong/swarm-blueprint.json、渲染执行板并登记活跃工程
 * - validate     对已有或待导入蓝图运行确定性代码体检（writeScopes 重叠 / DAG 环 / 5 段完整性）
 * - approve      解除 needs_confirmation 锁，解锁 swarm.add 派工
 * - advance      推进指定 Phase 的 freeze/build/review/verify/land 或单切片状态（完成 land 时检测换脑红线）
 * - yield        当前主调度会话在安全边界收口退场，释放租约并置 awaiting_fresh_session 等待 Sidecar 拉起新会话
 * - claim        新会话从暂停/等待/阻塞态认领蓝图租约继续推进
 * - check-scope  对照 git 改动核查实际改动文件是否越出蓝图声明的 writeScopes
 * - status       查看蓝图当前状态、活跃 Phase 5 段进展与未闭环门禁
 * - render-board 按当前蓝图重新渲染 .tiangong/execution-board.md
 * - close        标记蓝图完结或放弃，并同步清理绑定与活跃工程登记
 */

import { liveSchedule } from '../core/engineering-runtime.mjs';
import { readEngineeringMetrics } from '../core/engineering-metrics.mjs';
import { getBlueprintReviewScope, isFinalReviewPhase, sliceRequiresReview } from '../core/blueprint-graph.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { decodeUtf8Text } from '../core/text-file-encoding.mjs';
import { verificationDiagnostic } from '../core/verification-diagnostic.mjs';
import { REVIEW_GUIDANCE } from '../core/engineering-review.mjs';
import {
  checkBlueprintDelivery,
  checkSliceDelivery,
  readIncrementalReview,
  sliceEvidenceKey
} from '../core/blueprint-evidence.mjs';
import {
  detectCrossSliceImplicitCoupling,
  queryCodegraphDependencies
} from '../core/codegraph-query.mjs';
import { formatRepairDigestLines } from '../core/repair-convergence.mjs';
import { getStateKey } from '../core/state.mjs';
import {
  acknowledgeSliceWrites,
  advanceBlueprintStage, computeBlueprintHash, findBlueprintSlice, matchPathToScopes,
  approveBlueprint,
  checkBlueprintWorkspaceScope,
  claimBlueprintSession,
  closeBlueprint,
  confirmBlueprintAttempt,
  getActiveBlueprintPhase,
  getActiveBlueprintPhases,
  getBlueprintRepairDigest,
  getBlueprintSchedule,
  getIncompleteBlueprintGates,
  grantSliceRepair,
  initBlueprint,
  invalidateBlueprintTarget,
  manageBlueprintResource,
  migrateBlueprint,
  readBlueprint,
  reassignBlueprintSlice, reviseBlueprint,
  resolveBlueprintPath,
  sanitizeBlueprint,
  setBlueprintPaused,
  syncExecutionBoardFile,
  validateBlueprint,
  yieldBlueprintSession
} from '../core/blueprint.mjs';
import {
  CLI_EXIT_CODES,
  exitCodeToOutcome,
  formatDoneLine,
  sanitizeTerminalText
} from '../core/cli-contract.mjs';

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const BOOL_FLAGS = new Set([
  'help',
  'require-approval',
  'save-draft',
  'dry-run',
  'reject-degradation',
  'clean-zero',
  'abandoned',
  'force',
  'stdin',
  'text',
  'compact'
]);

const VALUE_FLAGS = new Set([
  'workspace',
  'paths',
  'file',
  'kind',
  'title',
  'blueprint',
  'conversation',
  'data-dir',
  'app-data-dir',
  'phase',
  'stage',
  'slice',
  'status',
  'summary',
  'evidence',
  'commit',
  'rounds',
  'base',
  'reason',
  'owner',
  'member',
  'model',
  'project-id',
  'attempt',
  'identity',
  'action',
  'resource',
  'scope',
  'holder',
  'contract',
  'design-reviewed',
  'repair-kind'
]);

const NON_EMPTY_VALUE_FLAGS = new Set([
  'workspace',
  'file',
  'blueprint',
  'rounds',
  'phase',
  'stage',
  'slice',
  'status',
  'base',
  'attempt',
  'resource',
  'action',
  'design-reviewed',
  'repair-kind'
]);

function parseBoolLiteral(rawVal) {
  const lower = String(rawVal ?? '').trim().toLowerCase();
  if (lower === 'false' || lower === '0') return false;
  if (lower === 'true' || lower === '1') return true;
  return null;
}

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let command = '';
  const flags = {};
  let parseError = '';
  let startIdx = 0;

  if (list.length > 0 && !String(list[0]).startsWith('-')) {
    command = redactCredentialText(list[0]).trim().toLowerCase();
    startIdx = 1;
  }

  for (let i = startIdx; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) continue;

    const eqIdx = token.indexOf('=');
    const hasInline = eqIdx > 2;
    const key = hasInline ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = hasInline ? token.slice(eqIdx + 1) : '';

    if (key === 'json') {
      if (hasInline) {
        const asBool = parseBoolLiteral(inlineVal);
        flags.json = asBool !== null ? asBool : inlineVal;
      } else {
        const next = list[i + 1];
        const canConsumePayload = (command === 'init' || command === 'validate') &&
          next !== undefined &&
          !String(next).startsWith('-');
        if (canConsumePayload) {
          const asBool = parseBoolLiteral(next);
          flags.json = asBool !== null ? asBool : String(next);
          i += 1;
        } else {
          flags.json = true;
        }
      }
      continue;
    }

    if (BOOL_FLAGS.has(key)) {
      if (hasInline) {
        const lower = inlineVal.trim().toLowerCase();
        flags[key] = lower !== 'false' && lower !== '0';
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      let val;
      if (hasInline) {
        val = inlineVal;
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
          if (!parseError) parseError = `参数 --${key} 缺少值`;
          continue;
        }
        val = String(next);
        i += 1;
      }
      if (NON_EMPTY_VALUE_FLAGS.has(key) && !val.trim()) {
        if (!parseError) parseError = `参数 --${key} 不能为空`;
        continue;
      }
      flags[key] = val;
      continue;
    }

    // 兼容未列举扩展参数
    if (hasInline) {
      flags[key] = inlineVal;
    } else {
      const next = list[i + 1];
      if (next !== undefined && !String(next).startsWith('--') && String(next) !== '-h') {
        flags[key] = String(next);
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags, parseError };
}

function tryReadGitHead(workspaceRoot) {
  if (!workspaceRoot) return '';
  try {
    return execFileSync('git', ['-C', workspaceRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
  } catch {
    return '';
  }
}

function readStdinUtf8() {
  return new Promise((resolveStdin) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolveStdin(raw));
    process.stdin.on('error', () => resolveStdin(''));
  });
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(redactCredentialsDeep(obj).value, null, 2) + '\n');
}

function appendAcceptanceCriteriaTextLines(textLines, criteria) {
  if (!Array.isArray(criteria) || criteria.length === 0) return;
  textLines.push(`原始验收锚点（${criteria.length} 项）：`);
  for (const item of criteria) {
    textLines.push(`- [ ] ${item}`);
  }
}

function outputBlueprint(payload, exitCode, { compact = false, outcome = '', textLines = [], doneFields = {} } = {}, ctx) {
  const resolvedOutcome = outcome || exitCodeToOutcome(exitCode);
  if (payload.ok && payload.blueprint?.kind === 'engineering' && !payload.schedule && payload.command !== 'validate') {
    const sch = liveSchedule(payload.blueprint, ctx, { inspectRecovery: false });
    payload.dispatch = { report: sch.report, batch: sch.batch.map(s => s.id), suggestions: sch.suggestions,
      policy: sch.policy, reading: sch.reading, experience: sch.experience, deferred: sch.deferred };
    if (compact) textLines.push(...sch.report.lines, ...(sch.experience || []));
  }
  if (compact) {
    const lines = [];
    for (const raw of textLines) {
      const clean = sanitizeTerminalText(redactCredentialText(raw), { singleLine: true });
      if (clean) lines.push(clean);
    }
    lines.push(formatDoneLine('blueprint', {
      cmd: payload.command || 'unknown',
      ok: Boolean(payload.ok),
      exit: exitCode,
      outcome: resolvedOutcome,
      ...redactCredentialsDeep(doneFields).value
    }));
    process.stdout.write(lines.join('\n') + '\n');
  } else {
    printJson({
      ...payload,
      exitCode,
      outcome: resolvedOutcome
    });
  }
  return exitCode;
}

function printUsage() {
  process.stdout.write([
    '天工（TianGong）依赖驱动工程施工蓝图 CLI（v3 / v1、v2 只读迁移）',
    '用法：node dist/blueprint-cli.mjs <init|validate|approve|migrate|revise|pause|resume|yield|claim|reassign|grant-repair|acknowledge-writes|confirm|resource|invalidate|advance|check-scope|check-acceptance|test-plan|test-report|status|render-board|close> [选项]',
    '',
    '常用选项：',
    '  --workspace <路径>          项目根目录（默认当前目录）',
    '  --conversation <会话ID>     当前宿主根会话 ID（未注入环境变量时显式传入，写操作必填）',
    '  --file <JSON路径>           init / validate 读取的蓝图 JSON 文件（亦可用 --stdin）',
    '  --kind <engineering|research> 快捷覆盖蓝图类型',
    '  --require-approval          强制进入 needs_confirmation 等用户拍板',
    '  revise --dry-run --file <修订JSON>  仅调整未开工切片；根会话用户批准摘要后去掉 --dry-run 应用',
    '  migrate --dry-run [--file <验收映射JSON>]  安全点预演；去掉 --dry-run 才备份并迁移，之后须批准',
    '  --phase <ID>                advance / check-scope 指定阶段 ID（v2 切片推进自动按全图定位）',
    '  --stage <freeze|build|review|verify|land>  advance 要推进的阶段门',
    '  --slice <ID>                advance / grant-repair / confirm / invalidate 指定切片 ID',
    '  test-plan [--paths <相对路径逗号列表或 JSON 数组>] [--file <耗时 JSON>]  只读分析变更关联、分级及专项测试',
    '  test-report --file <工作区相对路径>  核对既有测试报告及慢用例，不签发凭据',
    '  check-acceptance --slice <ID>  只读核对待审切片的写入归属、复核、终审及机检，暂停期间也可用',
    '  revise --dry-run --file <JSON>  暂停后用 changes 中的 sliceId、verifyCmd 批量替换未验收切片的无效查询，应用前须根会话用户批准',
    '  --status <pending|in_progress|in_review|accepted|blocked|completed|skipped> 目标状态（v2/v3 编排切片开工由 swarm.add/invoke_subagent 自动预占，禁手工 --slice ... --status in_progress）',
    '  --member / --owner <名字>   reassign / grant-repair 指定目标工程师（Swarm 限 1–24 字符）',
    '  --model <模型ID>            grant-repair 指定目标工程师模型档位',
    '  --design-reviewed <说明>    grant-repair 触达软熔断（默认 3 轮）后，附 ≥8 字架构/不变量收敛说明才可续修；触达硬熔断（默认审查 5 轮或含编译累计 8 轮）须用户显式拍板',
    '  --repair-kind <review|build> grant-repair 区分审查返修（默认 review）与编译修复（build，须存在真实构建/测试失败回执）',
    '  acknowledge-writes --slice <ID> [--workspace <路径>] [--conversation <ID>] 经根会话用户发送「确认写入归属 <切片ID> <签名>」后合规登记历史脏文件/未授权写入归属',
    '  --attempt <ID> --identity <标识> confirm 确认派工回执/超时/撤销（孤儿无 attempt 在途切片可用 --slice <ID> --status aborted 核实回退）',
    '  --action <acquire|release> --resource <键> --holder <ID> resource 管理独占资源锁',
    '  --contract <ID>             invalidate 按契约 ID 失效下游证据',
    '  --summary <摘要>            本段完成摘要或说明',
    '  --evidence <实证>           verify 阶段的实机验证证据',
    '  --commit <SHA>              land 阶段的基线提交号（默认自动读取 HEAD）',
    '  --rounds <N>                review 阶段累计审查轮次',
    '  --base <SHA>                check-scope 对比基准提交号',
    '  --abandoned --reason <原因> close / invalidate / grant-repair 说明原因（已暂停且硬停的孤儿蓝图允许新根会话安全废弃）',
    '  --text / --compact          输出防刷屏紧凑文本与单行 tg-done 机器状态（默认 JSON）',
    '',
    '统一退出码：0=成功 | 1=运行错误或体检失败 | 2=参数/用法错误 | 3=带告警完成（如越界或建议换脑） | 4=需人工决策门禁（禁盲目重试）'
  ].join('\n') + '\n');
}

async function readBlueprintInputFromFlags(flags) {
  let rawText = '';
  if (typeof flags.file === 'string' && flags.file.trim()) {
    const abs = resolve(flags.file.trim());
    if (!existsSync(abs)) {
      throw new Error(`找不到蓝图输入文件：${abs}`);
    }
    rawText = decodeUtf8Text(readFileSync(abs));
    if (rawText === null) throw new CliUsageError('蓝图输入不是有效 UTF-8，请另存后重试');
  } else if (flags.stdin) {
    rawText = await readStdinUtf8();
  } else if (typeof flags.json === 'string' && flags.json.trim()) {
    rawText = flags.json;
  } else {
    throw new CliUsageError('请通过 --file <蓝图JSON路径> 或 --stdin 提供蓝图内容');
  }
  const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  if (typeof flags.kind === 'string' && flags.kind.trim()) {
    parsed.kind = flags.kind.trim();
  }
  if (typeof flags.title === 'string' && flags.title.trim()) {
    parsed.projectTitle = flags.title.trim();
  }
  return parsed;
}

function collectScopeLiteralPaths(scopes) {
  const out = [];
  for (const raw of (Array.isArray(scopes) ? scopes : [])) {
    const s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!s || s === '.' || /[*?[{]/.test(s)) continue;
    const base = s.slice(s.lastIndexOf('/') + 1);
    if (/\.[a-z0-9_-]+$/i.test(base) && !base.startsWith('.')) {
      out.push(s);
    }
  }
  return out;
}

function normalizeGraphFileKey(rawPath) {
  const norm = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function hasDirOrGlobScope(scopes) {
  for (const raw of (Array.isArray(scopes) ? scopes : [])) {
    const s = String(raw || '').trim().replace(/\\/g, '/');
    if (!s) continue;
    if (/[*?[{]/.test(s) || /\/+$/.test(s) || s === '.') return true;
    const clean = s.replace(/^\.\//, '');
    const base = clean.slice(clean.lastIndexOf('/') + 1);
    const hasExt = /\.[a-z0-9_-]+$/i.test(base) && !base.startsWith('.');
    if (!hasExt) return true;
  }
  return false;
}

function hasIndexedStaleFiles(depGraph, focusFiles = null) {
  if (!depGraph || !Array.isArray(depGraph.staleFiles) || depGraph.staleFiles.length === 0) return false;
  const indexedSet = new Set(
    (Array.isArray(depGraph.indexedFiles) ? depGraph.indexedFiles : []).map(normalizeGraphFileKey).filter(Boolean)
  );
  if (indexedSet.size === 0) return false;
  const rawFocusSet = Array.isArray(focusFiles) && focusFiles.length > 0
    ? new Set(focusFiles.map(normalizeGraphFileKey).filter(Boolean))
    : null;
  const focusSet = rawFocusSet && rawFocusSet.size > 0 ? rawFocusSet : null;
  return depGraph.staleFiles.some((f) => {
    const key = normalizeGraphFileKey(f);
    return indexedSet.has(key) && (!focusSet || focusSet.has(key));
  });
}

function collectBlueprintTargetFiles(bp, { dataDir, slice = null, phase = null, slices = null } = {}) {
  const files = new Set();
  const inputFiles = new Set();
  const fallbackScopesSet = new Set();
  const addList = (arr, targetSet = files) => {
    if (!Array.isArray(arr)) return 0;
    let count = 0;
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        targetSet.add(item.trim().replace(/\\/g, '/'));
        count += 1;
      }
    }
    return count;
  };
  const targetPhases = slice || Array.isArray(slices)
    ? []
    : phase
      ? [phase]
      : (Array.isArray(bp?.phases) ? bp.phases : []);
  const targetSlices = slice
    ? [slice]
    : Array.isArray(slices)
      ? slices
      : targetPhases.flatMap((p) => (p?.stages?.build?.waves || []).flatMap((w) => w.slices || []));

  for (const s of targetSlices) {
    if (!s) continue;
    let slicePrivateFileCount = 0;
    if (bp?.id && s.id) {
      try {
        const stored = getStateKey(sliceEvidenceKey(bp, s), { dataDir });
        slicePrivateFileCount += addList(stored?.checkpointScopedFiles);
        if (stored?.checkpointReviewVersions && typeof stored.checkpointReviewVersions === 'object') {
          slicePrivateFileCount += addList(Object.keys(stored.checkpointReviewVersions));
        }
        if (stored?.scopedVersions && typeof stored.scopedVersions === 'object') {
          slicePrivateFileCount += addList(Object.keys(stored.scopedVersions));
        }
        if (Array.isArray(stored?.inReviewLedger)) {
          for (const entry of stored.inReviewLedger) {
            slicePrivateFileCount += addList(entry?.fileNames);
            slicePrivateFileCount += addList(entry?.prevScopedFiles);
          }
        }
        if (Array.isArray(stored?.previousReview?.scopedFiles)) {
          slicePrivateFileCount += addList(stored.previousReview.scopedFiles);
        }
      } catch {
        // Fail-Open：单切片缓存不可读不影响其余文件收集
      }
    }
    // 仅当切片尚未落盘任何私有快照文件时，才回退使用其声明的 writeScopes；
    // 已拥有权威私有快照文件的切片严禁再展开宽目录/Glob writeScopes，避免挤爆 CodeGraph 扇出预算。
    if (slicePrivateFileCount === 0) {
      addList(s.writeScopes, fallbackScopesSet);
    }
    addList(collectScopeLiteralPaths(s.writeScopes), files);
    addList(collectScopeLiteralPaths(s.inputs), inputFiles);
  }

  // 阶段级调用：仅将对应阶段 freeze.sharedFiles 中尚未出现在已收集文件里的声明项纳入 fallbackScopes
  if (!slice && !Array.isArray(slices) && targetPhases.length > 0) {
    const fileKeySet = new Set([...files].map(normalizeGraphFileKey).filter(Boolean));
    for (const p of targetPhases) {
      const shared = Array.isArray(p?.stages?.freeze?.sharedFiles) ? p.stages.freeze.sharedFiles : [];
      for (const raw of shared) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const clean = raw.trim().replace(/\\/g, '/');
        if (!fileKeySet.has(normalizeGraphFileKey(clean))) {
          fallbackScopesSet.add(clean);
        }
      }
    }
  }

  return {
    targetFiles: [...files],
    inputFiles: [...inputFiles],
    fallbackScopes: [...fallbackScopesSet]
  };
}

export function buildCliDepGraph(
  workspaceRoot,
  bp,
  targetFiles = [],
  { maxHops = 2, scopesFallback = null, inputCandidates = null } = {}
) {
  try {
    const wsRoot = String(workspaceRoot || bp?.workspaceRoot || '').trim();
    if (!wsRoot) return null;
    const probe = queryCodegraphDependencies(wsRoot, [], { maxHops: 1 });
    if (!probe?.available) return null;

    const indexedList = Array.isArray(probe.indexedFiles) ? probe.indexedFiles : [];
    const indexedKeySet = new Set(indexedList.map(normalizeGraphFileKey).filter(Boolean));

    const merged = new Set();
    for (const f of (Array.isArray(targetFiles) ? targetFiles : [])) {
      if (typeof f === 'string' && f.trim()) {
        merged.add(f.trim().replace(/\\/g, '/'));
      }
    }
    // 仅将已命中 CodeGraph 索引的输入文件纳入查询集，绝不混入未索引非代码文档
    for (const inp of (Array.isArray(inputCandidates) ? inputCandidates : [])) {
      if (typeof inp !== 'string' || !inp.trim()) continue;
      const clean = inp.trim().replace(/\\/g, '/');
      if (indexedKeySet.has(normalizeGraphFileKey(clean))) {
        merged.add(clean);
      }
    }

    const scopes = Array.isArray(scopesFallback) && scopesFallback.length > 0 ? scopesFallback : null;
    if (scopes && indexedList.length > 0) {
      for (const lit of collectScopeLiteralPaths(scopes)) {
        if (indexedKeySet.has(normalizeGraphFileKey(lit))) {
          merged.add(lit);
        }
      }
      if (merged.size === 0 || hasDirOrGlobScope(scopes)) {
        for (const idxFile of indexedList) {
          if (merged.size >= 400) break;
          if (matchPathToScopes(idxFile, scopes)) {
            merged.add(idxFile);
          }
        }
      }
    }

    if (merged.size === 0) return probe;
    const depGraph = queryCodegraphDependencies(wsRoot, [...merged], { maxHops });
    return depGraph?.available ? depGraph : null;
  } catch {
    return null;
  }
}

function collectCrossSliceCouplingWarnings(workspaceRoot, bp) {
  try {
    const wsRoot = String(workspaceRoot || bp?.workspaceRoot || '').trim();
    if (!wsRoot || !bp || typeof bp !== 'object' || !Array.isArray(bp.phases)) {
      return { items: [], messages: [] };
    }
    const probe = queryCodegraphDependencies(wsRoot, [], { maxHops: 1 });
    if (!probe?.available) {
      return { items: [], messages: [] };
    }

    const allSlices = bp.phases.flatMap((p) => (p.stages?.build?.waves || []).flatMap((w) => w.slices || []));
    if (allSlices.length < 2) {
      return { items: [], messages: [] };
    }

    const allScopes = allSlices.flatMap((s) => (Array.isArray(s?.writeScopes) ? s.writeScopes : []));
    if (allScopes.length === 0) {
      return { items: [], messages: [] };
    }

    const targetFiles = new Set(collectScopeLiteralPaths(allScopes));
    for (const idxFile of (Array.isArray(probe.indexedFiles) ? probe.indexedFiles : [])) {
      if (matchPathToScopes(idxFile, allScopes)) {
        targetFiles.add(idxFile);
        if (targetFiles.size >= 500) break;
      }
    }
    if (targetFiles.size === 0) {
      return { items: [], messages: [] };
    }

    const depGraph = queryCodegraphDependencies(wsRoot, [...targetFiles], { maxHops: 2 });
    if (!depGraph?.available) {
      return { items: [], messages: [] };
    }

    const items = detectCrossSliceImplicitCoupling(bp, depGraph);
    const messages = items.map((item) => `[CodeGraph 隐式耦合预警] ${item.message}（${item.suggestion}）`);
    return { items, messages };
  } catch {
    return { items: [], messages: [] };
  }
}

export async function runBlueprintCli(argv = process.argv.slice(2)) {
  const { command, flags, parseError } = parseCliArgs(argv);
  if (flags.help || !command || command === 'help') {
    printUsage();
    return CLI_EXIT_CODES.OK;
  }

  const compact = Boolean((flags.text || flags.compact) && flags.json !== true);
  if (parseError) {
    return outputBlueprint(
      { ok: false, command, error: parseError },
      CLI_EXIT_CODES.USAGE,
      { compact, textLines: [`! ${parseError}`], doneFields: { code: 'INVALID_USAGE' } }
    );
  }
  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();
  const blueprintPath = typeof flags.blueprint === 'string' && flags.blueprint.trim()
    ? resolve(flags.blueprint.trim())
    : '';
  const conversationId = String(flags.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;
  const appDataDir = typeof flags['app-data-dir'] === 'string'
    ? flags['app-data-dir']
    : (process.env.ANTIGRAVITY_APP_DATA_DIR || undefined);

  const context = { dataDir, appDataDir, conversationId, workspaceRoot };
  const emitBlueprintOutput = (payload, exitCode, opts) => outputBlueprint(payload, exitCode, opts, context);
  try {
    if (process.env.ANTIGRAVITY_CONVERSATION_ID && conversationId !== process.env.ANTIGRAVITY_CONVERSATION_ID &&
        !['status','validate','check-scope'].includes(command)) throw new CliUsageError('禁止代其他会话修改工程');
    if (command === 'test-plan' || command === 'test-report') {
      const { data, lines } = verificationDiagnostic(command, workspaceRoot, flags);
      return emitBlueprintOutput({ command, ...data }, data.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, { compact, textLines: lines });
    }
    if (command === 'revise') {
      const revision = await readBlueprintInputFromFlags(flags);
      const res = reviseBlueprint({ workspaceRoot, blueprintPath, conversationId, dataDir, appDataDir, revision, dryRun: Boolean(flags['dry-run']) });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact, textLines: !res.ok ? ['! ' + (res.message || res.code)] : [res.before + ' → ' + res.after + '：' + res.reason,
          ...res.changes.map(c => JSON.stringify(c)), res.dryRun ? '待根会话用户单独输入：批准调度修订 ' + res.signature : '调度修订已应用。',
          ...(res.changes.some(c => c.needsCheckpoint) ? ['机检修订生效后，恢复工程并对已交回切片重新执行 in_review，按新快照复核和机检。'] : [])]
      });
    }
    if (command === 'migrate') {
      const mapping = flags.file || flags.stdin ? await readBlueprintInputFromFlags(flags) : {};
      const res = migrateBlueprint({ workspaceRoot, blueprintPath, conversationId, dataDir, appDataDir, mapping, dryRun: Boolean(flags['dry-run']) });
      const exitCode = !res.ok
        ? CLI_EXIT_CODES.ERROR
        : (!res.dryRun && res.blueprint?.status === 'needs_confirmation' ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.OK);
      const textLines = res.ok
        ? [res.dryRun ? ['只读预演，待核实：' + res.pending?.join('、'), ...(res.issues || [])].join('；') : res.migrated
            ? `蓝图已安全迁移至 v3（原版备份：${res.backupPath || '-'}，状态：${res.blueprint?.status || ''}）`
            : '蓝图已是 v3，无需迁移。']
        : [`! ${res.message || res.code || '蓝图迁移失败'}`];
      return emitBlueprintOutput({ command, ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { migrated: Boolean(res.migrated), status: res.blueprint?.status || '', code: res.code || '' }
      });
    }
    if (command === 'grant-repair') {
      const res = grantSliceRepair({
        workspaceRoot,
        blueprintPath,
        conversationId,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        memberName: typeof flags.member === 'string' ? flags.member : (typeof flags.owner === 'string' ? flags.owner : ''),
        model: typeof flags.model === 'string' ? flags.model : '',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        designReviewed: typeof flags['design-reviewed'] === 'string' ? flags['design-reviewed'] : '',
        repairKind: typeof flags['repair-kind'] === 'string' ? flags['repair-kind'] : 'review',
        dataDir,
        appDataDir
      });
      const decisionCodes = new Set(['REPAIR_CIRCUIT_BREAKER', 'REPAIR_HARD_STOP', 'STRUCTURAL_BLOCKER', 'BUILD_FAILURE_EVIDENCE_REQUIRED']);
      const exitCode = res.ok
        ? CLI_EXIT_CODES.OK
        : (decisionCodes.has(res.code) ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.ERROR);
      const stallLines = !res.ok && res.code === 'REPAIR_CIRCUIT_BREAKER' && res.stall
        ? [
            `  停滞原因码：${res.stall.reasonCode || 'unknown'}${res.stall.trend ? ` | 趋势：${res.stall.trend}` : ''}${Number.isFinite(res.stall.streak) ? `（连续 ${res.stall.streak} 轮）` : ''}`,
            ...(res.stall.message ? [`  停滞诊断：${res.stall.message}`] : [])
          ]
        : [];
      const textLines = res.ok
        ? [`已向 ${flags.member || flags.owner} 授予切片 ${res.sliceId} 受控修复权（${res.attemptId}，类型=${res.repairKind || 'review'}）`]
        : [
            `! ${res.message || res.code}`,
            ...stallLines,
            ...(res.extendPrompt ? [`  追加轮次口令（根会话用户输入）：${res.extendPrompt}`] : []),
            ...(res.convergePrompt ? [`  收敛放行口令（根会话用户输入）：${res.convergePrompt}`] : []),
            ...(res.acknowledgePrompt ? [`  归属签认口令（根会话用户输入）：${res.acknowledgePrompt}`] : [])
          ];
      return emitBlueprintOutput({ command, ...res }, exitCode, {
        compact,
        textLines,
        doneFields: {
          attemptId: res.attemptId || '',
          sliceId: res.sliceId || '',
          code: res.code || '',
          ...(res.stall?.reasonCode ? { stallReason: res.stall.reasonCode } : {})
        }
      });
    }
    if (command === 'acknowledge-writes') {
      const res = acknowledgeSliceWrites({
        workspaceRoot,
        blueprintPath,
        conversationId,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        dataDir,
        appDataDir
      });
      const exitCode = res.ok
        ? CLI_EXIT_CODES.OK
        : (res.code === 'WRITE_ACK_REQUIRED' ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.ERROR);
      const textLines = res.ok
        ? [res.alreadyClean
            ? res.message
            : `已核实根会话用户签认并登记切片 ${res.sliceId} 写入归属（签名 ${String(res.signature || '').slice(0, 12)}）`]
        : [
            `! ${res.message || res.code}`,
            ...(res.acknowledgePrompt ? [`  根会话用户输入：${res.acknowledgePrompt}`] : [])
          ];
      return emitBlueprintOutput({ command, ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { sliceId: res.sliceId || '', code: res.code || '', signature: res.signature || '' }
      });
    }
    if (command === 'confirm') {
      const res = confirmBlueprintAttempt({
        workspaceRoot,
        blueprintPath,
        conversationId,
        attemptId: typeof flags.attempt === 'string' ? flags.attempt : '',
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        memberIdentity: typeof flags.identity === 'string' ? flags.identity : '',
        status: typeof flags.status === 'string' ? flags.status : 'confirmed',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir,
        appDataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok
          ? (res.orphanReset
              ? `已核实无宿主成员与派工记录，回退孤儿在途切片 ${res.sliceId || res.attempt?.sliceId || ''} -> pending`
              : `已更新派工记录 ${res.attempt?.attemptId || ''} -> ${res.attempt?.status || ''}`)
          : `! ${res.message || res.code}`],
        doneFields: { attemptId: res.attempt?.attemptId || '', sliceId: res.sliceId || res.attempt?.sliceId || '', status: res.attempt?.status || '', code: res.code || '' }
      });
    }
    if (command === 'resource') {
      const res = manageBlueprintResource({
        workspaceRoot,
        blueprintPath,
        conversationId,
        action: typeof flags.action === 'string' ? flags.action : 'acquire',
        resourceKey: typeof flags.resource === 'string' ? flags.resource : '',
        holderId: typeof flags.holder === 'string' ? flags.holder : (typeof flags.owner === 'string' ? flags.owner : (typeof flags.slice === 'string' ? flags.slice : '')),
        dataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok ? `资源 ${flags.resource} ${flags.action || 'acquire'} 成功` : `! ${res.message || res.code}`],
        doneFields: { resource: flags.resource || '', action: flags.action || 'acquire', code: res.code || '' }
      });
    }
    if (command === 'invalidate') {
      const res = invalidateBlueprintTarget({
        workspaceRoot,
        blueprintPath,
        conversationId,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        contractId: typeof flags.contract === 'string' ? flags.contract : '',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [res.ok ? `已按依赖图失效下游证据（受影响切片：${(res.impact?.affectedSliceIds || []).join('、') || '无'}）` : `! ${res.message || res.code}`],
        doneFields: { invalidatedSlices: (res.impact?.affectedSliceIds || []).length, code: res.code || '' }
      });
    }
    if (command === 'reassign') {
      const res = reassignBlueprintSlice({ workspaceRoot, blueprintPath, conversationId, sliceId: flags.slice,
        owner: flags.owner, reason: flags.reason, dataDir, appDataDir });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR,
        { compact, textLines: [res.ok ? '已收回原作者写权，替补只能接管原切片' : res.message] });
    }
    if (command === 'pause' || command === 'resume') {
      const res = setBlueprintPaused({
        workspaceRoot,
        blueprintPath,
        conversationId,
        paused: command === 'pause',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        force: Boolean(flags.force),
        dataDir
      });
      return emitBlueprintOutput({ command, ...res }, res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR,
        { compact, textLines: [res.ok ? (res.paused ? '暂停新派工（已挂起自动换脑；注意：Antigravity 宿主不会对 Swarm worker 触发插件钩子，请立即在看板发一条 [done] 休眠声明或取消/退役 monitor，避免 paused 期间每 3–9 分钟被 [stall] 反复唤醒空耗额度；复工请执行 resume）' : '恢复前请对账在途成员') : res.message] });
    }
    if (command === 'yield') {
      const res = yieldBlueprintSession({
        workspaceRoot,
        blueprintPath,
        conversationId,
        reason: typeof flags.reason === 'string' && flags.reason.trim() ? flags.reason.trim() : 'watermark',
        projectId: typeof flags['project-id'] === 'string' ? flags['project-id'] : '',
        model: typeof flags.model === 'string' ? flags.model : '',
        dataDir,
        appDataDir
      });
      const needsDecisionCodes = new Set(['OUT_OF_SCOPE_DIRTY', 'LOW_QUOTA_PAUSED', 'CYCLE_HARD_STOPPED', 'BLUEPRINT_IN_PROGRESS', 'ACTIVE_WORKERS_REMAIN']);
      const exitCode = res.ok
        ? CLI_EXIT_CODES.OK
        : (needsDecisionCodes.has(res.code) ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.ERROR);
      const textLines = res.ok
        ? ['已收口退场并释放租约（state=awaiting_fresh_session）：请直接结束本轮回复，天工 Sidecar 核验本会话彻底空闲后将自动拉起全新干净会话继续推进。']
        : [`! ${res.message || res.code || '退场换脑失败'}`];
      return emitBlueprintOutput({ command, ...res }, exitCode, {
        compact,
        textLines,
        doneFields: {
          cycleState: res.cycle?.state || res.blueprint?.runtime?.cycle?.state || '',
          code: res.code || ''
        }
      });
    }
    if (command === 'claim') {
      const res = claimBlueprintSession({
        workspaceRoot,
        blueprintPath,
        conversationId,
        projectId: typeof flags['project-id'] === 'string' ? flags['project-id'] : '',
        model: typeof flags.model === 'string' ? flags.model : '',
        force: Boolean(flags.force),
        dataDir,
        appDataDir
      });
      const exitCode = res.ok
        ? CLI_EXIT_CODES.OK
        : (res.code === 'ACTIVE_OWNER_RUNNING' ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.ERROR);
      const textLines = res.ok
        ? [`已认领蓝图租约（generation=${res.generation || 1}），请先执行 status 核对客观待办后继续推进。`]
        : [`! ${res.message || res.code || '认领蓝图失败'}`];
      return emitBlueprintOutput({ command, ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { generation: res.generation || 0, code: res.code || '' }
      });
    }
    if (command === 'init') {
      const input = await readBlueprintInputFromFlags(flags);
      const res = initBlueprint(input, {
        workspaceRoot,
        blueprintPath,
        conversationId,
        requireApproval: Boolean(flags['require-approval']),
        saveDraftOnError: Boolean(flags['save-draft']),
        dataDir,
        appDataDir
      });
      const hasExplicitWorkspace = typeof flags.workspace === 'string' && Boolean(flags.workspace.trim());
      const criteria = res.blueprint?.acceptanceCriteria || [];
      const couplingRoot = hasExplicitWorkspace ? workspaceRoot : (res.blueprint?.workspaceRoot || workspaceRoot);
      const coupling = res.blueprint
        ? collectCrossSliceCouplingWarnings(couplingRoot, res.blueprint)
        : { items: [], messages: [] };
      const mergedValidation = res.validation && coupling.messages.length > 0
        ? { ...res.validation, warnings: [...(res.validation.warnings || []), ...coupling.messages] }
        : res.validation;
      const mergedWarnings = [...(mergedValidation?.warnings || [])];
      const exitCode = !res.ok
        ? CLI_EXIT_CODES.ERROR
        : (res.status === 'needs_confirmation' ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.OK);
      const textLines = [];
      if (!res.ok) {
        for (const e of (res.validation?.errors || [])) textLines.push(`! ${e}`);
        if (textLines.length === 0) textLines.push(`! ${res.message || res.code || '蓝图初始化失败'}`);
        appendAcceptanceCriteriaTextLines(textLines, criteria);
      } else if (res.status === 'needs_confirmation') {
        textLines.push('[需人工拍板 · 禁止盲目重试]');
        for (const r of (res.validation?.confirmationReasons || res.confirmationReasons || [])) {
          textLines.push(`- ${r}`);
        }
        for (const w of coupling.messages) textLines.push(`[预警] ${w}`);
        appendAcceptanceCriteriaTextLines(textLines, criteria);
      } else {
        textLines.push(`蓝图初始化就绪：${res.blueprint?.projectTitle || ''}（${res.blueprint?.kind || 'engineering'}）`);
        for (const w of coupling.messages) textLines.push(`[预警] ${w}`);
        appendAcceptanceCriteriaTextLines(textLines, criteria);
      }
      return emitBlueprintOutput({
        command: 'init',
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        ...res,
        ...(mergedValidation ? { validation: mergedValidation } : {}),
        ...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
        ...(coupling.items.length > 0 ? { implicitCouplingWarnings: coupling.items } : {})
      }, exitCode, {
        compact,
        textLines,
        doneFields: {
          status: res.status || '',
          code: res.code || '',
          acceptanceCriteriaCount: criteria.length,
          ...(coupling.items.length > 0 ? { couplingWarnings: coupling.items.length } : {})
        }
      });
    }

    if (command === 'validate') {
      let targetObj = null;
      if (flags.file || flags.stdin || (typeof flags.json === 'string' && flags.json.trim())) {
        targetObj = await readBlueprintInputFromFlags(flags);
      } else {
        const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
        targetObj = readBlueprint(resolved);
      }
      const hasExplicitWorkspace = typeof flags.workspace === 'string' && Boolean(flags.workspace.trim());
      const sanitized = sanitizeBlueprint(targetObj);
      const criteria = sanitized?.acceptanceCriteria || [];
      const validation = validateBlueprint(targetObj);
      const couplingRoot = hasExplicitWorkspace ? workspaceRoot : (sanitized?.workspaceRoot || workspaceRoot);
      const coupling = sanitized
        ? collectCrossSliceCouplingWarnings(couplingRoot, sanitized)
        : { items: [], messages: [] };
      const mergedValidation = coupling.messages.length > 0
        ? { ...validation, warnings: [...(validation.warnings || []), ...coupling.messages] }
        : validation;
      const mergedWarnings = [...(mergedValidation.warnings || [])];
      const exitCode = !validation.ok
        ? CLI_EXIT_CODES.ERROR
        : (validation.needsConfirmation ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.OK);
      const textLines = [];
      if (!validation.ok) {
        for (const e of (validation.errors || [])) textLines.push(`! ${e}`);
      } else if (validation.needsConfirmation) {
        textLines.push('[体检通过但需人工确认]');
        for (const r of (validation.confirmationReasons || [])) textLines.push(`- ${r}`);
      } else {
        textLines.push('蓝图确定性体检通过（无错误、无需阻塞确认）。');
      }
      for (const w of coupling.messages) textLines.push(`[预警] ${w}`);
      const planning = validation.ok && sanitized?.kind === 'engineering' && sanitized.version === 3
        ? getBlueprintSchedule({ ...sanitized, status: 'draft' }).suggestions : [];
      for (const s of planning) textLines.push('计划建议（未批准）：' + s.summary);
      appendAcceptanceCriteriaTextLines(textLines, criteria);
      return emitBlueprintOutput({
        ...(planning.length ? { suggestions: planning } : {}),
        ok: validation.ok,
        command: 'validate',
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        validation: mergedValidation,
        ...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
        ...(coupling.items.length > 0 ? { implicitCouplingWarnings: coupling.items } : {})
      }, exitCode, {
        compact,
        textLines,
        doneFields: {
          errors: (validation.errors || []).length,
          needsConfirmation: Boolean(validation.needsConfirmation),
          acceptanceCriteriaCount: criteria.length,
          ...(coupling.items.length > 0 ? { couplingWarnings: coupling.items.length } : {})
        }
      });
    }

    if (command === 'approve') {
      const res = approveBlueprint({
        appDataDir,
        workspaceRoot,
        blueprintPath,
        conversationId,
        acceptDegradation: flags['reject-degradation'] ? false : true,
        dataDir
      });
      const exitCode = res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
      const textLines = res.ok
        ? [`蓝图已批准解锁：status=${res.blueprint?.status || 'ready'}`]
        : [`! ${res.message || res.code || '蓝图批准失败'}`];
      return emitBlueprintOutput({ command: 'approve', ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { status: res.blueprint?.status || '', code: res.code || '' }
      });
    }

    if (command === 'advance') {
      const stage = typeof flags.stage === 'string' ? flags.stage : '';
      let rounds;
      if (flags.rounds !== undefined) {
        const parsedRounds = Number(flags.rounds);
        if (!Number.isInteger(parsedRounds) || parsedRounds < 0) {
          throw new CliUsageError(`--rounds 需要非负整数，收到：${String(flags.rounds)}`);
        }
        rounds = parsedRounds;
      }
      const commitHash = typeof flags.commit === 'string' && flags.commit.trim()
        ? flags.commit.trim()
        : (stage.toLowerCase() === 'land' ? tryReadGitHead(workspaceRoot) : '');
      const sliceIdFlag = typeof flags.slice === 'string' ? flags.slice : '';
      const phaseIdFlag = typeof flags.phase === 'string' ? flags.phase : '';
      const statusFlag = typeof flags.status === 'string' ? flags.status : 'completed';

      // Fail-Open 构造 CodeGraph 依赖图，统一透传给 advanceBlueprintStage 单源裁决（含切片 in_review/accepted 与阶段推进）
      let advanceDepGraph = null;
      try {
        const preBpPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
        const preBp = preBpPath ? readBlueprint(preBpPath) : null;
        if (preBp && preBp.version === 3 && preBp.orchestration) {
          if (sliceIdFlag) {
            const foundPre = findBlueprintSlice(preBp, sliceIdFlag);
            if (foundPre?.slice) {
              const { targetFiles, inputFiles, fallbackScopes } = collectBlueprintTargetFiles(preBp, { dataDir, slice: foundPre.slice });
              advanceDepGraph = buildCliDepGraph(preBp.workspaceRoot || workspaceRoot, preBp, targetFiles, {
                scopesFallback: fallbackScopes,
                inputCandidates: inputFiles
              });
            }
          } else if (['review', 'verify', 'land'].includes(stage.toLowerCase())) {
            const targetPhase = phaseIdFlag
              ? (preBp.phases || []).find((p) => p.id === phaseIdFlag)
              : getActiveBlueprintPhase(preBp);
            if (targetPhase) {
              const isFinalAgg = getBlueprintReviewScope(preBp) === 'final_only' && isFinalReviewPhase(preBp, targetPhase) && (preBp.phases || []).length > 1;
              const { targetFiles, inputFiles, fallbackScopes } = collectBlueprintTargetFiles(preBp, {
                dataDir,
                phase: isFinalAgg ? null : targetPhase
              });
              advanceDepGraph = buildCliDepGraph(preBp.workspaceRoot || workspaceRoot, preBp, targetFiles, {
                scopesFallback: fallbackScopes,
                inputCandidates: inputFiles
              });
            }
          }
        }
      } catch {
        advanceDepGraph = null;
      }

      const res = advanceBlueprintStage({
        workspaceRoot,
        blueprintPath,
        conversationId,
        phaseId: phaseIdFlag,
        stage,
        sliceId: sliceIdFlag,
        status: statusFlag,
        summary: typeof flags.summary === 'string' ? flags.summary : '',
        evidence: typeof flags.evidence === 'string' ? flags.evidence : '',
        commitHash,
        rounds,
        cleanZero: flags['clean-zero'] === undefined ? undefined : Boolean(flags['clean-zero']),
        dataDir,
        appDataDir,
        ...(advanceDepGraph ? { depGraph: advanceDepGraph } : {})
      });
      const resImpactedFiles = Array.isArray(res.codegraphImpactedFiles) ? res.codegraphImpactedFiles : [];
      const resCouplingSource = typeof res.couplingSource === 'string' ? res.couplingSource : '';
      let exitCode = CLI_EXIT_CODES.OK;
      let outcome = '';
      if (!res.ok) {
        if (res.code === 'INVALID_STAGE') exitCode = CLI_EXIT_CODES.USAGE;
        else if (res.code === 'BLUEPRINT_NOT_EXECUTABLE') exitCode = CLI_EXIT_CODES.NEEDS_DECISION;
        else exitCode = CLI_EXIT_CODES.ERROR;
      } else if (res.cycleCheck?.shouldYield) {
        exitCode = CLI_EXIT_CODES.OK_WITH_WARNINGS;
        outcome = 'cycle_recommended';
      }
      const textLines = [];
      if (!res.ok) {
        if (res.issues?.length) textLines.push(...res.issues.map(issue => `! ${issue}`));
        else textLines.push(`! ${res.message || res.code || '推进阶段失败'}`);
        if (resCouplingSource && resImpactedFiles.length > 0) {
          textLines.push(`耦合分析来源：${resCouplingSource}（CodeGraph 波及文件：${resImpactedFiles.join('、')}）`);
        }
      } else {
        if (res.cycleCheck?.shouldYield) {
          textLines.push(`[自动换脑提醒 · 免截断] 阶段已落地且触达换脑红线：${(res.cycleCheck.reasons || []).join('；')}。请执行 blueprint-cli yield 释放租约并结束本轮，由 Sidecar 自动拉起干净新会话。`);
        }
        textLines.push(`已推进阶段 ${res.phase?.id || ''}（蓝图状态：${res.blueprintStatus || ''}）`);
      }
      return emitBlueprintOutput({
        command: 'advance',
        ...res,
        ...(resCouplingSource ? { couplingSource: resCouplingSource } : {})
      }, exitCode, {
        compact,
        outcome,
        textLines,
        doneFields: {
          phase: res.phase?.id || '',
          blueprintStatus: res.blueprintStatus || '',
          shouldYield: res.cycleCheck?.shouldYield,
          code: res.code || '',
          ...(resCouplingSource ? { couplingSource: resCouplingSource } : {}),
          ...(resImpactedFiles.length > 0 ? { codegraphImpacted: resImpactedFiles.length } : {})
        }
      });
    }

    if (command === 'check-scope') {
      const res = checkBlueprintWorkspaceScope({
        workspaceRoot,
        blueprintPath,
        conversationId,
        phaseId: typeof flags.phase === 'string' ? flags.phase : '',
        baseCommit: typeof flags.base === 'string' ? flags.base : '',
        dataDir
      });
      const outOfScope = Array.isArray(res.outOfScope) ? res.outOfScope : [];
      const exitCode = !res.ok
        ? CLI_EXIT_CODES.ERROR
        : (outOfScope.length > 0 ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK);
      const outcome = !res.ok ? '' : (outOfScope.length > 0 ? 'out_of_scope' : '');
      const textLines = [];
      if (!res.ok) {
        textLines.push(`! ${res.message || res.code || '范围核查失败'}`);
      } else if (outOfScope.length > 0) {
        textLines.push(`[越界告警 · 免截断 共 ${outOfScope.length} 个片外文件]`);
        for (const f of outOfScope) textLines.push(`! ${f}`);
      } else {
        textLines.push(`范围核查通过：片内 ${(res.inScope || []).length} 个文件，零越界改动。`);
      }
      return emitBlueprintOutput({ command: 'check-scope', ...res }, exitCode, {
        compact,
        outcome,
        textLines,
        doneFields: {
          inScope: (res.inScope || []).length,
          outOfScope: outOfScope.length,
          code: res.code || ''
        }
      });
    }

    if (command === 'check-acceptance') {
      const bp = readBlueprint(resolveBlueprintPath(conversationId, {workspaceRoot,blueprintPath,dataDir}));
      if (flags.slice) {
        const found = findBlueprintSlice(bp, flags.slice);
        if (!found || bp.version !== 3 || !bp.orchestration || bp.approvalHash !== computeBlueprintHash(bp) ||
            !validateBlueprint(bp, { preflight: true }).ok || found.slice.status !== 'in_review' || flags.scope ||
            (flags.phase && flags.phase !== found.phase.id)) throw new CliUsageError('请指定已批准工程中待复核的 --slice，不能与 --scope 混用');
        const { targetFiles: sliceTargetFiles, inputFiles: sliceInputFiles, fallbackScopes: sliceFallbackScopes } = collectBlueprintTargetFiles(bp, { dataDir, slice: found.slice });
        const depGraph = buildCliDepGraph(bp.workspaceRoot || workspaceRoot, bp, sliceTargetFiles, {
          scopesFallback: sliceFallbackScopes,
          inputCandidates: sliceInputFiles
        });
        const result = checkSliceDelivery(bp, found.phase, found.slice, 'preflight',
          { dataDir, appDataDir, now: Date.now(), match: matchPathToScopes, depGraph });
        const review = result.review;
        const depGraphHasStale = hasIndexedStaleFiles(depGraph, sliceTargetFiles);
        const couplingSource = review?.couplingSource ||
          result.couplingSource ||
          (depGraphHasStale
            ? 'regex_fallback'
            : (depGraph
                ? (depGraph.available && depGraph.truncated !== true ? 'codegraph' : 'regex_fallback')
                : ''));
        const codegraphImpactedFiles = Array.isArray(result.codegraphImpactedFiles) && result.codegraphImpactedFiles.length > 0
          ? result.codegraphImpactedFiles
          : (Array.isArray(review?.codegraphImpactedFiles) ? review.codegraphImpactedFiles : []);
        const couplingLines = couplingSource
          ? [`耦合分析来源：${couplingSource}${codegraphImpactedFiles.length ? `（CodeGraph 波及文件：${codegraphImpactedFiles.join('、')}）` : ''}`]
          : [];
        const shardLines = review?.sharded && Array.isArray(review.shards)
          ? [
            `建议分片派审（共 ${review.shards.length} 片，预估 ~${Math.round((review.totalEstTokens || 0) / 1000)}K tokens，并集覆盖 100% 即可签发）：`,
            ...review.shards.map(s => `  [${s.id}] (${s.group}, ${s.fileCount} 文件, ~${Math.round((s.estTokens || 0) / 1000)}K): ${s.files.join(', ')}`)
          ]
          : [];
        const formatRequiredLine = (name) => {
          const base = `${review.deleted.includes(name) ? '读删除补丁' : '必读'}：${name}`;
          const anchor = review.diffAnchors?.[name];
          if (!anchor) return base;
          const rangeText = anchor.hunks?.length
            ? `: ${anchor.hunks.join(', ')}${anchor.moreHunks ? ` +${anchor.moreHunks}段` : ''}`
            : '';
          const tag = anchor.isDeletedFile
            ? `删除文件 -${anchor.removed}`
            : (anchor.isNewFile ? `新文件 +${anchor.added}` : `+${anchor.added}/-${anchor.removed}`);
          return `${base} [变更锚点 ${tag}${rangeText}]`;
        };
        const ackWsArg = bp.workspaceRoot ? ` --workspace "${bp.workspaceRoot}"` : '';
        const ackConvArg = bp.activeConversationId ? ` --conversation "${bp.activeConversationId}"` : '';
        const structuralLines = result.hasStructuralBlocker
          ? [
            `[结构性硬阻塞 · 严禁先空转派审] 存在不可通过继续审改自愈的写入归属异常，请先向用户汇报并处置：`,
            ...(result.structuralBlockers || []).map(b => `  - ${b}`),
            ...(result.acknowledgePrompt ? [`  合规签认：请用户在当前根会话单独输入「${result.acknowledgePrompt}」，再执行 blueprint-cli acknowledge-writes --slice ${found.slice.id}${ackWsArg}${ackConvArg}`] : [])
          ]
          : [];
        const lines = review ? [
          ...structuralLines,
          result.summary,
          `当前快照：${review.digest}`,
          ...couplingLines,
          REVIEW_GUIDANCE,
          ...shardLines,
          ...review.required.map(formatRequiredLine),
          ...(result.reusedFrom ? ['已重放主规划机检，原验收切片：' + result.reusedFrom] : result.verifyCmd ? [`${result.requiresCommandRevision ? '待修订的查询命令（不要重跑）' : '快照后主规划机检'}：${result.verifyCmd}`] : [])
        ] : [...structuralLines, ...couplingLines];
        if (result.ok) lines.push('预检通过，尚未验收；实际放行时重新核实。');
        else lines.push(...(result.issues || [result.message]).map(issue => `! ${issue}`));
        const checkExitCode = result.ok
          ? CLI_EXIT_CODES.OK
          : (result.hasStructuralBlocker ? CLI_EXIT_CODES.NEEDS_DECISION : CLI_EXIT_CODES.ERROR);
        return emitBlueprintOutput({
          command,
          sliceId: found.slice.id,
          preflight: true,
          ...result,
          ...(couplingSource ? { couplingSource, codegraphImpactedFiles } : {})
        }, checkExitCode, {
          compact,
          textLines: lines,
          doneFields: {
            code: result.code || '',
            ...(couplingSource ? { couplingSource } : {}),
            ...(codegraphImpactedFiles.length ? { codegraphImpacted: codegraphImpactedFiles.length } : {})
          }
        });
      }
      const phase = bp?.phases.find(p => p.id === flags.phase);
      if (!phase || bp.version !== 3 || bp.approvalHash !== computeBlueprintHash(bp) || !validateBlueprint(bp).ok ||
          !['local','production'].includes(flags.scope || 'local')) throw new CliUsageError('请核实已批准的工程、--phase 与 --scope local|production');
      const isFinalAgg = getBlueprintReviewScope(bp) === 'final_only' && isFinalReviewPhase(bp, phase) && (bp.phases || []).length > 1;
      const { targetFiles: phaseTargetFiles, inputFiles: phaseInputFiles, fallbackScopes: phaseFallbackScopes } = collectBlueprintTargetFiles(bp, { dataDir, phase: isFinalAgg ? null : phase });
      const depGraph = buildCliDepGraph(bp.workspaceRoot || workspaceRoot, bp, phaseTargetFiles, {
        scopesFallback: phaseFallbackScopes,
        inputCandidates: phaseInputFiles
      });
      const result = checkBlueprintDelivery(bp, phase, flags.scope === 'production' ? 'production' : 'verify',
        { dataDir, appDataDir, now: Date.now(), match: matchPathToScopes, depGraph });
      const phaseDepGraphHasStale = hasIndexedStaleFiles(depGraph, phaseTargetFiles);
      const couplingSource = result.couplingSource ||
        (phaseDepGraphHasStale
          ? 'regex_fallback'
          : (depGraph
              ? (depGraph.available && depGraph.truncated !== true ? 'codegraph' : 'regex_fallback')
              : ''));
      const codegraphImpactedFiles = Array.isArray(result.codegraphImpactedFiles) ? result.codegraphImpactedFiles : [];
      const checks = result.checks || result.acceptance?.items || [];
      const lines = checks.map(x => x.id + '：' + x.status + '（原始 ' + x.rawStatus + '）' + (x.evidence ? ' ' + x.evidence.reportDigest : ''));
      if (couplingSource) {
        lines.push(`耦合分析来源：${couplingSource}${codegraphImpactedFiles.length ? `（CodeGraph 波及文件：${codegraphImpactedFiles.join('、')}）` : ''}`);
      }
      if (result.reused?.length) lines.push('已重放主规划机检：' + result.reused.join('、'));
      return emitBlueprintOutput({
        command,
        scope: flags.scope || 'local',
        candidateDigest: phase.checkpoint?.digest,
        ...result,
        ...(couplingSource ? { couplingSource, codegraphImpactedFiles } : {})
      }, result.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR, {
        compact,
        textLines: [result.message || '当前候选核实通过', ...lines],
        doneFields: {
          ...(couplingSource ? { couplingSource } : {}),
          ...(codegraphImpactedFiles.length ? { codegraphImpacted: codegraphImpactedFiles.length } : {})
        }
      });
    }
    if (command === 'status') {
      const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
      const bp = readBlueprint(resolved);
      if (!bp) {
        return emitBlueprintOutput(
          { ok: false, command: 'status', code: 'BLUEPRINT_NOT_FOUND', blueprintPath: resolved },
          CLI_EXIT_CODES.ERROR,
          { compact, textLines: [`! 未找到蓝图文件：${resolved}`], doneFields: { code: 'BLUEPRINT_NOT_FOUND' } }
        );
      }
      const validation = validateBlueprint(bp);
      const activePhase = getActiveBlueprintPhase(bp);
      const activePhases = getActiveBlueprintPhases(bp);
      const schedule = liveSchedule(bp, context, { review: true });
      if (schedule.report && bp.version === 3 && bp.orchestration && bp.approvalHash && bp.approvalHash === computeBlueprintHash(bp)) {
        const reviewSlices = (schedule.inReview || [])
          .map((item) => item.slice)
          .filter((s) => s && sliceRequiresReview(bp, s));
        if (reviewSlices.length > 0) {
          const { targetFiles: revFiles, inputFiles: revInputFiles, fallbackScopes: revFallbackScopes } = collectBlueprintTargetFiles(bp, { dataDir, slices: reviewSlices });
          const revDepGraph = buildCliDepGraph(bp.workspaceRoot || workspaceRoot, bp, revFiles, {
            scopesFallback: revFallbackScopes,
            inputCandidates: revInputFiles
          });
          if (revDepGraph?.available) {
            schedule.review = readIncrementalReview(bp, {
              ...context,
              dataDir,
              appDataDir,
              now: Date.now(),
              match: matchPathToScopes,
              depGraph: revDepGraph
            });
          }
        }
      }
      const repairDigest = getBlueprintRepairDigest(bp, { dataDir });
      const repairDigestLines = repairDigest?.slices?.length > 0
        ? formatRepairDigestLines(repairDigest)
        : [];
      const incompleteGates = getIncompleteBlueprintGates(bp);
      const criteria = bp.acceptanceCriteria || [];
      const activeIdsText = activePhases.length > 0 ? activePhases.map((p) => `${p.id}(${p.title})`).join('、') : '无';
      const reviewScope = getBlueprintReviewScope(bp);
      const orchText = bp.kind === 'engineering'
        ? (bp.orchestration || (Number(bp.version || 1) < 3 ? 'swarm' : 'subagent'))
        : '';
      const modeDesc = orchText ? ` · ${orchText} · ${reviewScope}` : '';
      const textLines = [
        `蓝图状态：${bp.status}（v${bp.version || 1} ${bp.kind}${modeDesc}），活跃阶段：${activeIdsText}，未闭环门禁：${incompleteGates.length}`
      ];
      if (!validation.ok) textLines.push(...validation.errors.map(issue => '! ' + issue));
      const metrics = schedule.report ? readEngineeringMetrics(bp, { dataDir, appDataDir }) : null;
      if (schedule.report) {
        textLines.push('批准指纹：' + (bp.approvalHash || '未批准'), ...schedule.report.lines, ...metrics.lines,
          ...(schedule.recovery?.lines || []), ...(schedule.review?.lines || []), ...(schedule.experience || []));
        for (const s of schedule.suggestions) textLines.push('待批准拆分：' + s.summary);
        for (const s of schedule.deferred) textLines.push('同批暂缓 ' + s.id + '：' + s.reason + '；' + s.nextTrigger);
      } else if (schedule.globalBlockReason) textLines.push(schedule.globalBlockReason);
      if (bp.requirements?.length) textLines.push('验收要求：' + bp.requirements.map(r => r.id + '[' + r.scope + ']').join('、'));
      if (schedule.ready.length > 0) {
        textLines.push(`就绪切片（${schedule.ready.length}）：${schedule.ready.slice(0, 8).map((s) => `${s.id}[${s.phaseId}]->${s.owner}`).join('、')}`);
      }
      if (schedule.inProgress.length > 0 || schedule.inReview.length > 0) {
        const needRevItems = schedule.inReview.filter((s) => sliceRequiresReview(bp, s.slice));
        const fastTrackItems = schedule.inReview.filter((s) => !sliceRequiresReview(bp, s.slice));
        const needRevText = needRevItems.map((s) => `${s.id}${bp.runtime?.sliceEvidence?.[s.id]?.invalidated ? '(已失效)' : ''}`).join('、') || '-';
        const fastTrackPart = fastTrackItems.length > 0
          ? ` | 待机检验收（免逐片审） ${fastTrackItems.length}（${fastTrackItems.map((s) => `${s.id}${bp.runtime?.sliceEvidence?.[s.id]?.invalidated ? '(已失效)' : ''}`).join('、')}）`
          : '';
        textLines.push(`执行态：在途 ${schedule.inProgress.length}（${schedule.inProgress.map((s) => s.id).join('、') || '-'}） | 待独立复核 ${needRevItems.length}（${needRevText}）${fastTrackPart}`);
      }
      if (schedule.blocked.length > 0) {
        const topBlocked = schedule.blocked.slice(0, 4).map((b) => `${b.id}(${(b.blockedBy || []).map((x) => x.reason).slice(0, 1).join('')})`).join('；');
        textLines.push(`阻塞（${schedule.blocked.length}）：${topBlocked}`);
      }
      if (repairDigestLines.length > 0) {
        textLines.push(...repairDigestLines);
      }
      appendAcceptanceCriteriaTextLines(textLines, criteria);
      const publicSchedule = {
        ...(schedule.report ? { batch: schedule.batch.map(s => s.id), deferred: schedule.deferred,
          suggestions: schedule.suggestions, report: schedule.report, metrics, policy: schedule.policy,
          recovery: schedule.recovery, review: schedule.review, tests: schedule.tests, experience: schedule.experience, reading: schedule.reading } : {}),
        ready: schedule.ready.map(({ slice, ...rest }) => rest),
        inProgress: schedule.inProgress.map(({ slice, ...rest }) => rest),
        inReview: schedule.inReview.map(({ slice, ...rest }) => rest),
        accepted: schedule.accepted.map(({ slice, ...rest }) => rest),
        blocked: schedule.blocked.map(({ slice, ...rest }) => rest),
        activeResources: schedule.activeResources || {},
        globalBlockReason: schedule.globalBlockReason || ''
      };
      return emitBlueprintOutput({
        ok: true,
        command: 'status',
        blueprintPath: resolved,
        version: bp.version || 1,
        status: bp.status,
        kind: bp.kind,
        orchestration: orchText,
        reviewScope,
        cycle: bp.runtime?.cycle || null,
        generation: bp.runtime?.generation || 1,
        coordinatorWriteLocked: Boolean(bp.runtime?.coordinatorWriteLocked),
        acceptanceCriteria: criteria,
        acceptanceCriteriaCount: criteria.length,
        activePhase: activePhase ? { id: activePhase.id, title: activePhase.title, status: activePhase.status, stages: activePhase.stages } : null,
        activePhases: activePhases.map((p) => ({ id: p.id, title: p.title, status: p.status, stages: p.stages })),
        schedule: publicSchedule,
        repairDigest,
        incompleteGates,
        validation,
        blueprint: bp
      }, CLI_EXIT_CODES.OK, {
        compact,
        textLines,
        doneFields: {
          version: bp.version || 1,
          status: bp.status,
          kind: bp.kind,
          orchestration: orchText,
          reviewScope,
          activePhase: activePhase?.id || '',
          activePhases: activePhases.map((p) => p.id).join(','),
          readySlices: schedule.ready.length,
          inProgress: schedule.inProgress.length,
          inReview: schedule.inReview.length,
          blockedSlices: schedule.blocked.length,
          incompleteGates: incompleteGates.length,
          acceptanceCriteriaCount: criteria.length
        }
      });
    }

    if (command === 'render-board') {
      const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
      const bp = readBlueprint(resolved);
      if (!bp) {
        return emitBlueprintOutput(
          { ok: false, command: 'render-board', code: 'BLUEPRINT_NOT_FOUND', blueprintPath: resolved },
          CLI_EXIT_CODES.ERROR,
          { compact, textLines: [`! 未找到蓝图文件：${resolved}`], doneFields: { code: 'BLUEPRINT_NOT_FOUND' } }
        );
      }
      const boardPath = syncExecutionBoardFile(bp, { dataDir });
      return emitBlueprintOutput(
        { ok: true, command: 'render-board', blueprintPath: resolved, boardPath },
        CLI_EXIT_CODES.OK,
        { compact, textLines: [`已渲染执行板：${boardPath}`], doneFields: { boardPath } }
      );
    }

    if (command === 'close') {
      const res = closeBlueprint({
        appDataDir,
        workspaceRoot,
        blueprintPath,
        conversationId,
        abandoned: Boolean(flags.abandoned),
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir
      });
      const exitCode = res.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
      const textLines = res.ok
        ? [res.takeoverAbandoned
            ? `已安全废弃原会话暂停的孤儿蓝图：status=${res.blueprint?.status || 'abandoned'}`
            : `蓝图已收口：status=${res.blueprint?.status || 'completed'}`]
        : [`! ${res.message || res.code || '关闭蓝图失败'}`];
      return emitBlueprintOutput({ command: 'close', ...res }, exitCode, {
        compact,
        textLines,
        doneFields: { status: res.blueprint?.status || '', code: res.code || '', ...(res.takeoverAbandoned ? { takeoverAbandoned: true } : {}) }
      });
    }

    return emitBlueprintOutput(
      { ok: false, command, error: `未知子命令：${command}` },
      CLI_EXIT_CODES.USAGE,
      { compact, textLines: [`! 未知子命令：${command}`], doneFields: { code: 'UNKNOWN_COMMAND' } }
    );
  } catch (err) {
    const isUsage = err instanceof CliUsageError;
    const exitCode = isUsage ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.ERROR;
    const errMsg = err?.message || String(err);
    return emitBlueprintOutput(
      { ok: false, command, error: errMsg },
      exitCode,
      { compact, textLines: [`! ${errMsg}`], doneFields: { code: isUsage ? 'INVALID_USAGE' : 'RUNTIME_ERROR' } }
    );
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runBlueprintCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${redactCredentialText(err?.message || String(err))}\n`);
    process.exitCode = 1;
  });
}
