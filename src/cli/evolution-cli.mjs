/**
 * 天工（TianGong）主动演进与记忆 CLI（打包至 dist/evolution-cli.mjs）
 * - 零第三方运行时依赖，UTF-8 无 BOM
 * - 子命令：scan（只读）/ evidence（只读）/ import-proposals（独占锁直写）/ mark-reviewed（独占锁直写）/ list（只读）/ status（只读）
 * - 退出码：0=成功 | 1=致命错误或全量拒绝 | 2=部分接受（既有成功也有被拒提案）
 */

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSyncWithRetry } from '../core/atomic-fs.mjs';
import { INBOX_STATUSES } from '../core/evolution-contract.mjs';
import { validateProposalInput } from '../core/evolution-engine.mjs';
import {
  collectClusterEvidence,
  markWorkspaceEvolveReviewed,
  scanWorkspaceEvolution
} from '../core/evolution-scan.mjs';
import {
  createInboxProposal,
  getEvolutionDbPath,
  getEvolutionSummary,
  isExclusiveLockActive,
  listInboxProposals,
  recordWorkspaceMeta,
  withExclusiveLock
} from '../core/evolution-store.mjs';
import { resolvePluginDataDir } from '../core/friction-log.mjs';
import { loadSettings } from '../core/settings.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../core/workspace-key.mjs';

export const EVOLUTION_CLI_EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  PARTIAL: 2
});

const VALID_STATUS_SET = new Set(INBOX_STATUSES);
const VALUE_FLAGS = new Set([
  'workspace',
  'since-days',
  'file',
  'status',
  'data-dir',
  'app-data-dir',
  'cluster',
  'limit',
  'until-id',
  'cutoff-ts'
]);
const BOOL_FLAGS = new Set(['json', 'help']);
const MAX_PROPOSALS_FILE_BYTES = 8 * 1024 * 1024;

function hasBomPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  if ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe)) return true;
  return false;
}

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let command = '';
  const flags = {};
  let startIdx = 0;

  if (list.length > 0 && !String(list[0]).startsWith('-')) {
    command = String(list[0] || '').trim().toLowerCase();
    startIdx = 1;
  }

  for (let i = startIdx; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      return { error: `未知位置参数：${token}`, command, flags };
    }

    const eqIdx = token.indexOf('=');
    const hasInline = eqIdx > 2;
    const key = hasInline ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = hasInline ? token.slice(eqIdx + 1) : '';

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
      let val = '';
      if (hasInline) {
        val = inlineVal;
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
          return { error: `参数 --${key} 缺少值`, command, flags };
        }
        val = String(next);
        i += 1;
      }
      if (!val.trim()) {
        return { error: `参数 --${key} 不能为空`, command, flags };
      }
      flags[key] = val;
      continue;
    }

    return { error: `未知参数：--${key}`, command, flags };
  }

  return { error: '', command, flags };
}

function createWriters(opts = {}) {
  const writeOut = typeof opts?.stdout === 'function'
    ? opts.stdout
    : (text) => process.stdout.write(text);
  const writeErr = typeof opts?.stderr === 'function'
    ? opts.stderr
    : (text) => process.stderr.write(text);
  return { writeOut, writeErr };
}

function emitJson(writeOut, payload) {
  writeOut(`${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * 输出顶层缩进、指定数组逐项单行的 JSON（控制体积，同时保证逐行可读、不产生超长单行）
 */
function emitJsonCompactArrays(writeOut, payload, compactKeys) {
  const keys = Object.keys(payload);
  const lines = ['{'];
  keys.forEach((key, idx) => {
    const value = payload[key];
    const tail = idx < keys.length - 1 ? ',' : '';
    if (compactKeys.has(key) && Array.isArray(value) && value.length > 0) {
      lines.push(`  ${JSON.stringify(key)}: [`);
      value.forEach((item, i) => {
        lines.push(`    ${JSON.stringify(item)}${i < value.length - 1 ? ',' : ''}`);
      });
      lines.push(`  ]${tail}`);
    } else {
      const body = JSON.stringify(value, null, 2).split('\n').join('\n  ');
      lines.push(`  ${JSON.stringify(key)}: ${body}${tail}`);
    }
  });
  lines.push('}');
  writeOut(`${lines.join('\n')}\n`);
}

function resolveSelfCliPath() {
  try {
    return fileURLToPath(import.meta.url).replace(/\\/g, '/');
  } catch {
    return 'dist/evolution-cli.mjs';
  }
}

function parseSinceDaysFlag(flags) {
  if (flags['since-days'] === undefined) return 7;
  const parsedDays = Number(flags['since-days']);
  if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
    throw new Error(`--since-days 必须为正数，收到：${String(flags['since-days'])}`);
  }
  return parsedDays;
}

function emitUsage(writeOut) {
  const lines = [
    '天工（TianGong）主动演进与记忆 CLI',
    '用法：node dist/evolution-cli.mjs <command> [选项]',
    '',
    '子命令：',
    '  scan              --workspace <abs> [--since-days 7] [--data-dir <dir>] [--json]',
    '  evidence          --workspace <abs> --cluster <聚类键> [--since-days 7] [--limit 4] [--app-data-dir <dir>] [--data-dir <dir>] [--json]',
    '  import-proposals  --workspace <abs> --file <proposals.json> [--data-dir <dir>] [--json]',
    '  mark-reviewed     --workspace <abs> --until-id <n> --cutoff-ts <ms> [--data-dir <dir>] [--json]',
    '  list              --workspace <abs> [--status pending] [--data-dir <dir>] [--json]',
    '  status            [--data-dir <dir>] [--json]',
    '',
    '退出码：0=成功 | 1=致命错误或全量拒绝 | 2=部分接受'
  ];
  writeOut(`${lines.join('\n')}\n`);
}

function resolveEffectiveDataDir(flags, opts) {
  const flagDir = typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()
    ? flags['data-dir'].trim()
    : '';
  if (flagDir) return resolve(flagDir);
  if (typeof opts?.dataDir === 'string' && opts.dataDir.trim()) {
    return resolve(opts.dataDir.trim());
  }
  return resolvePluginDataDir();
}

function resolveRequiredWorkspace(flags) {
  const raw = typeof flags.workspace === 'string' ? flags.workspace.trim() : '';
  if (!raw) {
    throw new Error('缺少必需参数：--workspace <abs>');
  }
  const normRoot = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
  const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
  return { normRoot, wsHash };
}

function readProposalsJsonFile(rawPath) {
  const cleanPath = String(rawPath || '').trim();
  if (!cleanPath) {
    throw new Error('缺少必需参数：--file <proposals.json>');
  }
  const absPath = resolve(cleanPath);
  if (!existsSync(absPath)) {
    throw new Error(`提案文件不存在：${absPath}`);
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error(`提案路径不是有效文件：${absPath}`);
  }
  if (st.size > MAX_PROPOSALS_FILE_BYTES) {
    throw new Error(`提案文件超过 ${MAX_PROPOSALS_FILE_BYTES} 字节上限`);
  }
  const buf = readFileSyncWithRetry(absPath, { encoding: null });
  if (!buf) {
    throw new Error(`无法读取提案文件：${absPath}`);
  }
  if (hasBomPrefix(buf)) {
    throw new Error(`提案文件包含 UTF-8/UTF-16 BOM，已拒绝读取：${absPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new Error(`提案文件 JSON 解析失败：${err?.message || 'invalid json'}`);
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.proposals)) {
    return parsed.proposals;
  }
  throw new Error('提案文件根节点必须为 JSON 数组（或包含 proposals 数组的对象）');
}

/**
 * 可单测 CLI 主入口
 * @param {string[]} argv
 * @param {{ dataDir?: string, now?: number, stdout?: (text: string) => void, stderr?: (text: string) => void }} [opts]
 * @returns {Promise<number>}
 */
export async function runEvolutionCli(argv = process.argv.slice(2), opts = {}) {
  const { writeOut } = createWriters(opts);
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    emitUsage(writeOut);
    return EVOLUTION_CLI_EXIT_CODES.OK;
  }

  const { error, command, flags } = parseCliArgs(list);
  if (flags.help) {
    emitUsage(writeOut);
    return EVOLUTION_CLI_EXIT_CODES.OK;
  }
  if (error) {
    emitJson(writeOut, { ok: false, command: command || '', error });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  }
  if (!command) {
    emitJson(writeOut, { ok: false, command: '', error: '缺少子命令（scan | evidence | import-proposals | mark-reviewed | list | status）' });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  }

  const dataDir = resolveEffectiveDataDir(flags, opts);
  const nowMs = Number.isFinite(Number(opts?.now)) && Number(opts.now) > 0
    ? Math.trunc(Number(opts.now))
    : Date.now();

  try {
    if (command === 'scan') {
      const { normRoot } = resolveRequiredWorkspace(flags);
      const sinceDays = parseSinceDaysFlag(flags);
      const scanRes = scanWorkspaceEvolution({
        dataDir,
        workspaceRoot: normRoot,
        sinceDays,
        now: nowMs
      });
      const cliPath = resolveSelfCliPath();
      const dataDirArg = typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()
        ? ` --data-dir "${dataDir.replace(/\\/g, '/')}"`
        : '';
      const review = scanRes.review
        ? {
            ...scanRes.review,
            command: `node "${cliPath}" mark-reviewed --workspace "${scanRes.workspaceRoot}" --until-id ${scanRes.review.untilId} --cutoff-ts ${scanRes.review.cutoffTs}${dataDirArg} --json`
          }
        : null;
      emitJsonCompactArrays(
        writeOut,
        {
          ok: true,
          ...scanRes,
          review,
          evidenceCommand: `node "${cliPath}" evidence --workspace "${scanRes.workspaceRoot}" --since-days ${scanRes.sinceDays} --cluster "<聚类键>"${dataDirArg} --json`
        },
        new Set(['clusters', 'coverage', 'staleAnchors'])
      );
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'evidence') {
      const { normRoot } = resolveRequiredWorkspace(flags);
      const sinceDays = parseSinceDaysFlag(flags);
      const clusterKey = typeof flags.cluster === 'string' ? flags.cluster.trim() : '';
      if (!clusterKey) {
        throw new Error('缺少必需参数：--cluster <聚类键>');
      }
      let limit = 4;
      if (flags.limit !== undefined) {
        limit = Number(flags.limit);
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new Error(`--limit 必须为正整数，收到：${String(flags.limit)}`);
        }
      }
      const appDataDir = typeof flags['app-data-dir'] === 'string' && flags['app-data-dir'].trim()
        ? resolve(flags['app-data-dir'].trim())
        : (typeof opts?.appDataDir === 'string' && opts.appDataDir.trim() ? resolve(opts.appDataDir.trim()) : undefined);
      const evidence = collectClusterEvidence({
        dataDir,
        appDataDir,
        workspaceRoot: normRoot,
        clusterKey,
        sinceDays,
        limit,
        now: nowMs
      });
      emitJsonCompactArrays(writeOut, { ok: evidence.found, ...evidence }, new Set(['items', 'availableKeys']));
      return evidence.found ? EVOLUTION_CLI_EXIT_CODES.OK : EVOLUTION_CLI_EXIT_CODES.ERROR;
    }

    if (command === 'mark-reviewed') {
      const { normRoot } = resolveRequiredWorkspace(flags);
      if (flags['until-id'] === undefined || flags['cutoff-ts'] === undefined) {
        throw new Error('缺少必需参数：--until-id <n> 与 --cutoff-ts <ms>（请原样执行 scan 输出的 review.command）');
      }
      const untilId = Number(flags['until-id']);
      const cutoffTs = Number(flags['cutoff-ts']);
      const summary = withExclusiveLock(
        () => markWorkspaceEvolveReviewed({
          dataDir,
          workspaceRoot: normRoot,
          untilId,
          cutoffTs,
          now: nowMs
        }),
        { dataDir, now: nowMs }
      );
      emitJson(writeOut, { ok: true, ...summary });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'import-proposals') {
      const { normRoot, wsHash } = resolveRequiredWorkspace(flags);
      if (typeof flags.file !== 'string' || !flags.file.trim()) {
        throw new Error('缺少必需参数：--file <proposals.json>');
      }
      const items = readProposalsJsonFile(flags.file);
      const settings = loadSettings({ dataDir });
      const inboxSoftCap = Number(settings?.modules?.quotaGuard?.evolution?.inboxSoftCap) || 100;

      const summary = withExclusiveLock(
        () => {
          let accepted = 0;
          let deduplicated = 0;
          const rejected = [];

          for (let index = 0; index < items.length; index += 1) {
            const rawItem = items[index];
            const v = validateProposalInput(rawItem);
            if (!v.ok) {
              rejected.push({ index, reason: v.reason });
              continue;
            }
            if (v.value.workspaceHash && v.value.workspaceHash !== wsHash) {
              rejected.push({ index, reason: 'workspaceHash 与 --workspace 不匹配' });
              continue;
            }
            const proposal = {
              ...v.value,
              workspaceHash: wsHash
            };
            const res = createInboxProposal(proposal, {
              dataDir,
              inboxSoftCap,
              skipIfLocked: false,
              now: nowMs
            });
            if (res.rejected) {
              rejected.push({ index, reason: res.reason || 'rejected' });
            } else if (res.deduplicated) {
              deduplicated += 1;
            } else if (res.id) {
              accepted += 1;
            } else {
              rejected.push({ index, reason: 'insert_failed' });
            }
          }

          return { accepted, deduplicated, rejected };
        },
        { dataDir, now: nowMs }
      );

      const totalOk = summary.accepted + summary.deduplicated;
      if (totalOk > 0) {
        recordWorkspaceMeta(wsHash, { workspaceRoot: normRoot, dataDir, now: nowMs });
      }
      let exitCode = EVOLUTION_CLI_EXIT_CODES.OK;
      if (items.length > 0) {
        if (summary.rejected.length === 0) {
          exitCode = EVOLUTION_CLI_EXIT_CODES.OK;
        } else if (totalOk > 0) {
          exitCode = EVOLUTION_CLI_EXIT_CODES.PARTIAL;
        } else {
          exitCode = EVOLUTION_CLI_EXIT_CODES.ERROR;
        }
      }

      emitJson(writeOut, {
        ok: exitCode !== EVOLUTION_CLI_EXIT_CODES.ERROR,
        workspaceHash: wsHash,
        accepted: summary.accepted,
        deduplicated: summary.deduplicated,
        rejected: summary.rejected
      });
      return exitCode;
    }

    if (command === 'list') {
      const { wsHash } = resolveRequiredWorkspace(flags);
      let status = '';
      if (flags.status !== undefined) {
        const cleanStatus = String(flags.status).trim().toLowerCase();
        if (!VALID_STATUS_SET.has(cleanStatus)) {
          throw new Error(`--status 仅允许 pending | approved | rejected，收到：${String(flags.status)}`);
        }
        status = cleanStatus;
      }

      const proposals = listInboxProposals({
        dataDir,
        workspaceHash: wsHash,
        ...(status ? { status } : {})
      });
      emitJson(writeOut, {
        ok: true,
        workspaceHash: wsHash,
        status: status || 'all',
        count: proposals.length,
        proposals
      });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    if (command === 'status') {
      const dbPath = getEvolutionDbPath(dataDir);
      const summary = getEvolutionSummary({ dataDir });
      const lockState = isExclusiveLockActive({ dataDir, now: nowMs });
      emitJson(writeOut, {
        ok: true,
        dataDir,
        dbPath,
        dbExists: summary.dbExists,
        summary,
        exclusiveLock: lockState
      });
      return EVOLUTION_CLI_EXIT_CODES.OK;
    }

    emitJson(writeOut, { ok: false, command, error: `未知子命令：${command}` });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  } catch (err) {
    emitJson(writeOut, {
      ok: false,
      command,
      error: String(err?.message || err || 'unknown_error')
    });
    return EVOLUTION_CLI_EXIT_CODES.ERROR;
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runEvolutionCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = EVOLUTION_CLI_EXIT_CODES.ERROR;
  });
}
