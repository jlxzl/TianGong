/**
 * 天工（TianGong）多阶段自动接力确定性 CLI（打包至 dist/relay-cli.mjs）
 *
 * 子命令：
 * - init           初始化 .claude/relay-state.json 并绑定当前会话
 * - status         查看当前接力状态、客观水位与换棒判定结果
 * - complete-stage 标记当前阶段完成并评估是否应当换棒
 * - handoff        安全门全检 -> CreateConversation 拉起下一棒 -> 核验 RUN_STATE_RUNNING 并落锁
 * - stop           结束或硬停止当前接力链
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  evaluateRelayReadiness,
  executeRelayHandoff,
  initRelayState,
  markRelayStageCompleted,
  stopRelayChain
} from '../core/relay.mjs';
import { loadSettings } from '../core/settings.mjs';

function parseCliArgs(argv) {
  const command = String(argv[0] || '').trim().toLowerCase();
  const flags = {};
  const listFlags = { stage: [], charter: [], tag: [] };

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    let key;
    let val;
    if (eqIdx > 2) {
      key = token.slice(2, eqIdx);
      val = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i += 1;
      } else {
        val = true;
      }
    }
    if (key in listFlags && typeof val === 'string') {
      listFlags[key].push(val);
    } else {
      flags[key] = val;
    }
  }

  return { command, flags, listFlags };
}

function splitCsvOrList(singleVal, listArr) {
  const out = [];
  if (Array.isArray(listArr)) out.push(...listArr);
  if (typeof singleVal === 'string' && singleVal.trim()) {
    for (const part of singleVal.split(',')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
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

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function printUsage() {
  process.stdout.write([
    '天工（TianGong）多阶段自动接力 CLI',
    '用法：node dist/relay-cli.mjs <init|status|complete-stage|handoff|stop> [选项]',
    '',
    '常用选项：',
    '  --workspace <路径>          项目根目录（默认当前目录）',
    '  --title <标题>              项目或下一棒标题',
    '  --stages <P0:底座,P1:核心>  有序阶段列表（可重复传 --stage "P0:底座"）',
    '  --charter <路径>            固定宪章/规程文档（可重复传）',
    '  --board <路径>              交接板路径（默认 .claude/execution-board.md）',
    '  --mode <swarm|single>       接力会话模式（默认 swarm）',
    '  --model <模型ID>            显式指定接力模型（省略则自动继承当前主会话模型）',
    '  --tag <标签>                新会话标签（可重复传）',
    '  --group <groupId>           归组到指定 conversationGroupId',
    '  --stage <ID>                complete-stage 指定要标记完成的阶段 ID',
    '  --commit <SHA>              complete-stage 指定基线提交号（默认自动读 HEAD）',
    '  --summary <摘要>            阶段完成摘要',
    '  --allow-dirty               handoff 时允许工作区存在未提交改动',
    '  --hard-stop --reason <原因> stop 时标记硬停止'
  ].join('\n') + '\n');
}

export async function runRelayCli(argv = process.argv.slice(2)) {
  const { command, flags, listFlags } = parseCliArgs(argv);
  if (!command || command === 'help' || flags.help) {
    printUsage();
    return 0;
  }

  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();
  const statePath = typeof flags.state === 'string' ? resolve(flags.state) : '';
  const conversationId = String(flags.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;
  const appDataDir = typeof flags['app-data-dir'] === 'string'
    ? flags['app-data-dir']
    : (process.env.ANTIGRAVITY_APP_DATA_DIR || undefined);
  const cliPath = fileURLToPath(import.meta.url);

  try {
    if (command === 'init') {
      const stages = splitCsvOrList(flags.stages, listFlags.stage);
      const charterFiles = splitCsvOrList(flags.charters, listFlags.charter);
      const tags = splitCsvOrList(flags.tags, listFlags.tag);
      const res = initRelayState({
        workspaceRoot,
        statePath,
        projectTitle: typeof flags.title === 'string' ? flags.title : '',
        charterFiles,
        boardFile: typeof flags.board === 'string' ? flags.board : '.claude/execution-board.md',
        stages,
        mode: typeof flags.mode === 'string' ? flags.mode : 'swarm',
        tags,
        conversationGroupId: typeof flags.group === 'string' ? flags.group : '',
        model: typeof flags.model === 'string' ? flags.model : '',
        conversationId,
        dataDir
      });
      printJson({ ok: true, command: 'init', ...res });
      return 0;
    }

    if (command === 'status') {
      const settings = loadSettings({ dataDir });
      const evalRes = evaluateRelayReadiness(conversationId, {
        settings,
        dataDir,
        appDataDir,
        workspaceRoot,
        statePath
      });
      printJson({ ok: true, command: 'status', ...evalRes });
      return 0;
    }

    if (command === 'complete-stage') {
      const baselineCommit = typeof flags.commit === 'string' && flags.commit.trim()
        ? flags.commit.trim()
        : tryReadGitHead(workspaceRoot);
      const done = markRelayStageCompleted({
        workspaceRoot,
        statePath,
        stageId: typeof flags.stage === 'string' ? flags.stage : (listFlags.stage[0] || ''),
        baselineCommit,
        summary: typeof flags.summary === 'string' ? flags.summary : '',
        conversationId,
        dataDir
      });
      const settings = loadSettings({ dataDir });
      const readiness = evaluateRelayReadiness(conversationId, {
        settings,
        dataDir,
        appDataDir,
        workspaceRoot,
        statePath: done.statePath
      });
      printJson({
        ok: true,
        command: 'complete-stage',
        completedStage: done.completedStage,
        statePath: done.statePath,
        shouldRelay: readiness.shouldRelay,
        reasons: readiness.reasons || [],
        blockedBy: readiness.blockedBy || '',
        nextStage: readiness.targetStage || null,
        metrics: readiness.metrics || null
      });
      return 0;
    }

    if (command === 'handoff') {
      const res = await executeRelayHandoff({
        workspaceRoot,
        statePath,
        conversationId,
        modelOverride: typeof flags.model === 'string' ? flags.model : '',
        titleOverride: typeof flags.title === 'string' ? flags.title : '',
        cliPath,
        allowDirty: Boolean(flags['allow-dirty']),
        forceQuota: Boolean(flags['force-quota']),
        forceSpawn: Boolean(flags['force-spawn']),
        dataDir,
        appDataDir
      });
      printJson({ command: 'handoff', ...res });
      return res.ok ? 0 : 1;
    }

    if (command === 'stop' || command === 'clear') {
      const res = stopRelayChain({
        workspaceRoot,
        statePath,
        conversationId,
        hardStop: Boolean(flags['hard-stop']),
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        dataDir
      });
      printJson({ command: 'stop', ...res });
      return 0;
    }

    printJson({ ok: false, error: `未知子命令：${command}` });
    return 1;
  } catch (err) {
    const errMsg = err?.message || String(err);
    const maybeSandboxNetErr =
      command === 'handoff' &&
      /(?:ECONNREFUSED|EPERM|EACCES|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|fetch failed|connect|network|loopback)/i.test(errMsg);
    printJson({
      ok: false,
      command,
      error: errMsg,
      ...(maybeSandboxNetErr
        ? {
            hint: '若本机 Antigravity 正在运行但无法访问 127.0.0.1 本地 LS 端口，请检查 Antigravity v2.39+ 终端网络沙箱是否拦截了回环地址访问，或改走 /handoff 手动交接。'
          }
        : {})
    });
    return 1;
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runRelayCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
