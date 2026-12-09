/**
 * 天工（TianGong）Swarm 全链路 5 段式施工蓝图确定性 CLI（打包至 dist/blueprint-cli.mjs）
 *
 * 子命令：
 * - init         读取蓝图 JSON（--file / --stdin）或参数，体检落盘 .claude/swarm-blueprint.json、渲染执行板并按需联动 /relay
 * - validate     对已有或待导入蓝图运行确定性代码体检（writeScopes 重叠 / DAG 环 / 5 段完整性）
 * - approve      解除 needs_confirmation 锁，解锁 swarm.add 派工
 * - advance      推进指定 Phase 的 freeze/build/review/verify/land 或单切片状态（完成 land 时自动联动 /relay）
 * - check-scope  对照 git 改动核查实际改动文件是否越出蓝图声明的 writeScopes
 * - status       查看蓝图当前状态、活跃 Phase 5 段进展与未闭环门禁
 * - render-board 按当前蓝图重新渲染 .claude/execution-board.md
 * - close        标记蓝图完结或放弃，并同步清理绑定与关联接力链
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  advanceBlueprintStage,
  approveBlueprint,
  checkBlueprintWorkspaceScope,
  closeBlueprint,
  getActiveBlueprintPhase,
  getIncompleteBlueprintGates,
  initBlueprint,
  readBlueprint,
  resolveBlueprintPath,
  syncExecutionBoardFile,
  validateBlueprint
} from '../core/blueprint.mjs';

function parseCliArgs(argv) {
  const command = String(argv[0] || '').trim().toLowerCase();
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return { command, flags };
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
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function printUsage() {
  process.stdout.write([
    '天工（TianGong）Swarm 5 段式全链路施工蓝图 CLI',
    '用法：node dist/blueprint-cli.mjs <init|validate|approve|advance|check-scope|status|render-board|close> [选项]',
    '',
    '常用选项：',
    '  --workspace <路径>          项目根目录（默认当前目录）',
    '  --file <JSON路径>           init / validate 读取的蓝图 JSON 文件（亦可用 --stdin）',
    '  --kind <engineering|research> 快捷覆盖蓝图类型',
    '  --require-approval          强制进入 needs_confirmation 等用户拍板',
    '  --phase <ID>                advance / check-scope 指定阶段 ID（默认当前活跃 Phase）',
    '  --stage <freeze|build|review|verify|land>  advance 要推进的阶段门',
    '  --slice <ID>                advance 要推进的单个切片 ID',
    '  --status <pending|in_progress|completed|skipped> 目标状态（默认 completed）',
    '  --summary <摘要>            本段完成摘要或说明',
    '  --evidence <实证>           verify 阶段的实机验证证据',
    '  --commit <SHA>              land 阶段的基线提交号（默认自动读取 HEAD）',
    '  --rounds <N>                review 阶段累计审查轮次',
    '  --base <SHA>                check-scope 对比基准提交号',
    '  --abandoned --reason <原因> close 时标记放弃'
  ].join('\n') + '\n');
}

async function readBlueprintInputFromFlags(flags) {
  let rawText = '';
  if (typeof flags.file === 'string' && flags.file.trim()) {
    const abs = resolve(flags.file.trim());
    if (!existsSync(abs)) {
      throw new Error(`找不到蓝图输入文件：${abs}`);
    }
    rawText = readFileSync(abs, 'utf8');
  } else if (flags.stdin) {
    rawText = await readStdinUtf8();
  } else if (typeof flags.json === 'string' && flags.json.trim()) {
    rawText = flags.json;
  } else {
    throw new Error('请通过 --file <蓝图JSON路径> 或 --stdin 提供蓝图内容');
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

export async function runBlueprintCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv);
  if (!command || command === 'help' || flags.help) {
    printUsage();
    return 0;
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

  try {
    if (command === 'init') {
      const input = await readBlueprintInputFromFlags(flags);
      const res = initBlueprint(input, {
        workspaceRoot,
        blueprintPath,
        conversationId,
        requireApproval: Boolean(flags['require-approval']),
        saveDraftOnError: Boolean(flags['save-draft']),
        dataDir
      });
      printJson({ command: 'init', ...res });
      return res.ok ? 0 : 1;
    }

    if (command === 'validate') {
      let targetObj = null;
      if (flags.file || flags.stdin || flags.json) {
        targetObj = await readBlueprintInputFromFlags(flags);
      } else {
        const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
        targetObj = readBlueprint(resolved);
      }
      const validation = validateBlueprint(targetObj);
      printJson({ ok: validation.ok, command: 'validate', validation });
      return validation.ok ? 0 : 1;
    }

    if (command === 'approve') {
      const res = approveBlueprint({
        workspaceRoot,
        blueprintPath,
        conversationId,
        acceptDegradation: flags['reject-degradation'] ? false : true,
        dataDir
      });
      printJson({ command: 'approve', ...res });
      return res.ok ? 0 : 1;
    }

    if (command === 'advance') {
      const stage = typeof flags.stage === 'string' ? flags.stage : '';
      const commitHash = typeof flags.commit === 'string' && flags.commit.trim()
        ? flags.commit.trim()
        : (stage.toLowerCase() === 'land' ? tryReadGitHead(workspaceRoot) : '');
      const res = advanceBlueprintStage({
        workspaceRoot,
        blueprintPath,
        conversationId,
        phaseId: typeof flags.phase === 'string' ? flags.phase : '',
        stage,
        sliceId: typeof flags.slice === 'string' ? flags.slice : '',
        status: typeof flags.status === 'string' ? flags.status : 'completed',
        summary: typeof flags.summary === 'string' ? flags.summary : '',
        evidence: typeof flags.evidence === 'string' ? flags.evidence : '',
        commitHash,
        rounds: flags.rounds !== undefined ? Number(flags.rounds) : undefined,
        cleanZero: flags['clean-zero'] === undefined ? undefined : String(flags['clean-zero']) !== 'false',
        dataDir,
        appDataDir
      });
      printJson({ command: 'advance', ...res });
      return res.ok ? 0 : 1;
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
      printJson({ command: 'check-scope', ...res });
      return res.ok ? 0 : 1;
    }

    if (command === 'status') {
      const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
      const bp = readBlueprint(resolved);
      if (!bp) {
        printJson({ ok: false, command: 'status', code: 'BLUEPRINT_NOT_FOUND', blueprintPath: resolved });
        return 1;
      }
      const validation = validateBlueprint(bp);
      const activePhase = getActiveBlueprintPhase(bp);
      const incompleteGates = getIncompleteBlueprintGates(bp);
      printJson({
        ok: true,
        command: 'status',
        blueprintPath: resolved,
        status: bp.status,
        kind: bp.kind,
        relayLinked: bp.relay.linked,
        activePhase: activePhase ? { id: activePhase.id, title: activePhase.title, status: activePhase.status, stages: activePhase.stages } : null,
        incompleteGates,
        validation,
        blueprint: bp
      });
      return 0;
    }

    if (command === 'render-board') {
      const resolved = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir });
      const bp = readBlueprint(resolved);
      if (!bp) {
        printJson({ ok: false, command: 'render-board', code: 'BLUEPRINT_NOT_FOUND', blueprintPath: resolved });
        return 1;
      }
      const boardPath = syncExecutionBoardFile(bp);
      printJson({ ok: true, command: 'render-board', blueprintPath: resolved, boardPath });
      return 0;
    }

    if (command === 'close') {
      const res = closeBlueprint({
        workspaceRoot,
        blueprintPath,
        conversationId,
        abandoned: Boolean(flags.abandoned),
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        stopRelay: flags['keep-relay'] ? false : true,
        dataDir
      });
      printJson({ command: 'close', ...res });
      return res.ok ? 0 : 1;
    }

    printJson({ ok: false, error: `未知子命令：${command}` });
    return 1;
  } catch (err) {
    printJson({ ok: false, command, error: err?.message || String(err) });
    return 1;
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
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
