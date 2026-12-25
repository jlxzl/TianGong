/**
 * 天工（TianGong）参考对标仓库追踪独立 CLI（打包至 dist/repo-watch-cli.mjs）
 * - 零第三方依赖，仅由人工手动触发（绝不自动扫描或自动入库）
 * - 项目级默认随项目走：<workspaceRoot>/.tiangong/repo-watch.json（可选 --local 写 .git/info/exclude）
 * - 全局级落在 ~/.tiangong/repo-watch.json；支持 --manifest 兼容只读巡检市场仓 upstream-sources.json
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLockSync } from '../core/atomic-fs.mjs';
import { auditDisplayText } from '../core/audit-display.mjs';
import {
  CLI_EXIT_CODES,
  CLI_OUTCOMES,
  emitCliOutputOrSpill,
  formatDoneLine
} from '../core/cli-contract.mjs';
import { checkWatchedRepos, fetchRepoHead, formatWatchReport } from '../modules/repo-watch/checker.mjs';
import {
  PROJECT_REPO_WATCH_REL,
  defaultIdForRepo,
  ensureGitLocalExclude,
  getGlobalWatchPath,
  getProjectWatchPath,
  loadWatchEntries,
  normalizeRepoSlug,
  readWatchManifestFile,
  validateAndNormalizeRepoEntry,
  writeWatchManifestFile
} from '../modules/repo-watch/store.mjs';

const SUBCOMMANDS = new Set(['check', 'add', 'mark-checked', 'list', 'remove']);
const VALUE_FLAGS = new Set([
  'scope',
  'workspace',
  'manifest',
  'id',
  'kind',
  'branch',
  'track',
  'exclude',
  'focus',
  'origin',
  'adopt',
  'sha',
  'proxy',
  'tiangong-home'
]);
const BOOL_FLAGS = new Set([
  'diff',
  'local',
  'json',
  'text',
  'strict-exit',
  'no-spill',
  'offline',
  'help'
]);

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const flags = {};
  const positionals = [];

  for (let i = 0; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawKey = eqIdx > 2 ? token.slice(2, eqIdx) : token.slice(2);
      const hasInlineVal = eqIdx > 2;

      if (BOOL_FLAGS.has(rawKey)) {
        if (hasInlineVal) {
          const val = token.slice(eqIdx + 1).trim().toLowerCase();
          flags[rawKey] = val !== 'false' && val !== '0';
        } else {
          flags[rawKey] = true;
        }
        continue;
      }

      if (VALUE_FLAGS.has(rawKey)) {
        let val = '';
        if (hasInlineVal) {
          val = token.slice(eqIdx + 1);
        } else {
          const next = list[i + 1];
          if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
            return { error: `参数 --${rawKey} 缺少值`, flags, positionals };
          }
          val = String(next);
          i += 1;
        }
        if (['manifest', 'track', 'exclude', 'adopt'].includes(rawKey)) {
          flags[rawKey] = Array.isArray(flags[rawKey]) ? [...flags[rawKey], val] : [val];
        } else {
          flags[rawKey] = val;
        }
        continue;
      }

      return { error: `未知参数：--${rawKey}`, flags, positionals };
    }
    if (token.startsWith('-') && token.length > 1) {
      return { error: `未知短参数：${token}`, flags, positionals };
    }
    positionals.push(token);
  }

  return { error: '', flags, positionals };
}

function splitCommaList(rawList) {
  const out = [];
  for (const item of (Array.isArray(rawList) ? rawList : [])) {
    for (const seg of String(item || '').split(',')) {
      const clean = seg.trim();
      if (clean) out.push(clean);
    }
  }
  return out;
}

function printUsage(errorMsg = '', stream = process.stdout) {
  const lines = [];
  if (errorMsg) {
    lines.push(`参数提示：${auditDisplayText(errorMsg, { singleLine: true })}`, '');
  }
  lines.push(
    '天工（TianGong）参考对标仓库追踪 CLI（仅人工手动触发）',
    '用法：node dist/repo-watch-cli.mjs <子命令> [参数] [选项]',
    '',
    '子命令：',
    '  check [id...]             检查已登记参考仓自上次分析节点后的增量（默认）',
    '  add <owner/repo>          显式登记一条对标仓库并记录当前 HEAD 基线',
    '  mark-checked <id|all>     确认审阅完成后，推进指定条目的分析节点 SHA',
    '  list                      列出当前项目/全局已登记的对标仓库与节点',
    '  remove <id>               移除不再跟踪的对标仓库',
    '',
    '常用选项：',
    '  --scope <project|global|all>  作用域（add/remove 默认 project；check/list/mark-checked 默认 all）',
    '  --workspace <dir>             项目根目录（默认当前目录，项目清单位于 .tiangong/repo-watch.json）',
    '  --manifest <path1,path2>      附加只读清单（兼容市场仓 upstream-sources.json）',
    '  --id <id>                     自定义条目标识（add 时可选）',
    '  --kind <type>                 类型：project | plugin | skill | framework | tool',
    '  --branch <name>               追踪分支（add 未填时自动取仓库默认分支）',
    '  --track <p1,p2>               关注路径白名单（逗号分隔）',
    '  --exclude <e1,e2>             排除噪音路径黑名单（逗号分隔）',
    '  --focus "<说明>"              对标关注点（供 AI 价值研判聚焦）',
    '  --origin "<备注>"             来源备注（如调研帖说明）',
    '  --adopt "<要点>"              记录已吸收落地项（add / mark-checked 可重复传）',
    '  --sha <40位SHA>               手动指定基线 SHA（add --offline 或 mark-checked）',
    '  --local                       仅 add(project)：将 .tiangong/repo-watch.json 追加进 .git/info/exclude',
    '  --diff                        check 时输出命中文件的截断 diff',
    '  --proxy <url>                 可选 HTTP 代理（不填则自动读环境变量）',
    '  --json / --text               输出格式（默认 json）',
    '  --strict-exit                 启用统一分层退出码（0=正常 / 1=异常 / 2=参数错 / 3=有更新或告警）',
    '  --no-spill                    禁用 >9.5 KB 自动临时文件落盘'
  );
  stream.write(lines.join('\n') + '\n');
}

function resolveStrictExitFlag(argv) {
  let strict = false;
  for (const raw of (Array.isArray(argv) ? argv : [])) {
    const token = String(raw ?? '');
    if (token === '--strict-exit') strict = true;
    else if (token.startsWith('--strict-exit=')) {
      const val = token.slice('--strict-exit='.length).trim().toLowerCase();
      strict = val !== 'false' && val !== '0';
    }
  }
  return strict;
}

export async function runRepoWatchCli(argv = process.argv.slice(2), io = {}) {
  const stream = io.stream || process.stdout;
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    printUsage('', stream);
    return CLI_EXIT_CODES.OK;
  }

  const { error, flags, positionals } = parseCliArgs(list);
  const strictExit = error ? resolveStrictExitFlag(list) : Boolean(flags['strict-exit']);
  if (error) {
    printUsage(error, stream);
    return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
  }
  if (flags.help) {
    printUsage('', stream);
    return CLI_EXIT_CODES.OK;
  }

  let subcmd = 'check';
  let args = positionals;
  if (positionals.length > 0 && SUBCOMMANDS.has(positionals[0])) {
    subcmd = positionals[0];
    args = positionals.slice(1);
  }

  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();
  const tiangongHome = flags['tiangong-home'] || io.tiangongHome;
  const isText = Boolean(flags.text) && !Boolean(flags.json);
  const noSpill = Boolean(flags['no-spill']);
  const netOpts = {
    proxy: flags.proxy,
    fetchImpl: io.fetchImpl,
    token: io.token,
    timeoutMs: io.timeoutMs
  };

  const emitResult = (payload, textBody, semanticExit, doneExtra = {}) => {
    const outcome = semanticExit === CLI_EXIT_CODES.OK
      ? CLI_OUTCOMES.OK
      : (semanticExit === CLI_EXIT_CODES.OK_WITH_WARNINGS ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.ERROR);
    const doneFields = {
      cmd: subcmd,
      ok: semanticExit !== CLI_EXIT_CODES.ERROR,
      exit: semanticExit,
      outcome,
      ...doneExtra
    };
    if (isText) {
      const out = `${textBody}\n${formatDoneLine('repo-watch', doneFields)}\n`;
      emitCliOutputOrSpill(out, {
        cliName: 'repo-watch',
        ext: 'md',
        noSpill,
        spillDir: io.spillDir,
        doneFields,
        stream,
        forceSpillCheck: Boolean(io.forceSpillCheck)
      });
    } else {
      // JSON 模式始终保持 stdout 为合法可解析 JSON，不替换成纯文本落盘提示
      const out = JSON.stringify({
        ok: semanticExit !== CLI_EXIT_CODES.ERROR,
        command: subcmd,
        exitCode: semanticExit,
        outcome,
        ...payload
      }, null, 2) + '\n';
      stream.write(out);
    }
    return strictExit ? semanticExit : CLI_EXIT_CODES.OK;
  };

  try {
    if (subcmd === 'list') {
      const scope = flags.scope || 'all';
      const extraManifests = splitCommaList(flags.manifest);
      const entries = loadWatchEntries({ scope, workspaceRoot, tiangongHome, extraManifests });
      const lines = entries.length === 0
        ? ['当前范围暂无已登记的对标参考仓库。']
        : [
            `已登记对标仓库（共 ${entries.length} 项）：`,
            ...entries.map((e) => {
              const sha = e.base_sha ? e.base_sha.slice(0, 10) : '未建基线';
              const focus = e.watch_focus ? ` | 关注：${auditDisplayText(e.watch_focus, { singleLine: true, maxChars: 80 })}` : '';
              return `- [${e.scope}/${e.kind}] ${e.id} -> ${e.repo}@${e.branch} (${sha})${focus}`;
            })
          ];
      return emitResult({ count: entries.length, entries }, lines.join('\n'), CLI_EXIT_CODES.OK, { count: entries.length });
    }

    if (subcmd === 'add') {
      const rawRepo = args[0];
      if (!rawRepo) {
        printUsage('add 子命令需要仓库参数（如 owner/repo 或 GitHub URL）', stream);
        return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
      }
      const scope = String(flags.scope || 'project').toLowerCase();
      if (scope !== 'project' && scope !== 'global') {
        printUsage(`add 的 --scope 仅支持 project 或 global，收到：${scope}`, stream);
        return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
      }
      const repo = normalizeRepoSlug(rawRepo);
      const id = String(flags.id || defaultIdForRepo(repo)).trim();

      let branch = String(flags.branch || '').trim();
      let baseSha = String(flags.sha || '').trim().toLowerCase();
      let baseDate = '';

      if (!flags.offline && !baseSha) {
        const head = await fetchRepoHead(repo, branch, netOpts);
        branch = head.branch;
        baseSha = head.sha;
        baseDate = head.date;
      } else if (!branch) {
        branch = 'main';
      }

      const nowIso = new Date().toISOString();
      const targetPath = scope === 'global'
        ? getGlobalWatchPath({ tiangongHome })
        : getProjectWatchPath(workspaceRoot);
      const nextEntry = validateAndNormalizeRepoEntry({
        id,
        repo,
        branch,
        kind: flags.kind || 'project',
        base_sha: baseSha,
        base_date: baseDate,
        last_checked_at: nowIso,
        tracked_paths: splitCommaList(flags.track),
        exclude_paths: splitCommaList(flags.exclude),
        watch_focus: flags.focus || '',
        adopted: Array.isArray(flags.adopt) ? flags.adopt : [],
        origin_note: flags.origin || ''
      });

      const existedIdx = withFileLockSync(`${targetPath}.lock`, () => {
        const existing = readWatchManifestFile(targetPath, { scope });
        const idx = existing.repos.findIndex((r) => r.id === nextEntry.id);
        const updatedList = existing.repos.map(({ scope: _s, sourceManifest: _m, readOnly: _r, ...rest }) => rest);
        if (idx >= 0) updatedList[idx] = nextEntry;
        else updatedList.push(nextEntry);
        writeWatchManifestFile(targetPath, updatedList);
        return idx;
      });
      let gitExclude = null;
      if (scope === 'project' && flags.local) {
        gitExclude = ensureGitLocalExclude(workspaceRoot, PROJECT_REPO_WATCH_REL);
      }

      const verb = existedIdx >= 0 ? '已更新' : '已登记';
      const localHint = gitExclude?.applied ? `（已局部排除出 Git：${gitExclude.excludePath}）` : '';
      const text = `${verb}对标仓库 [${scope}/${nextEntry.kind}] ${nextEntry.id} -> ${nextEntry.repo}@${nextEntry.branch}（基线 ${nextEntry.base_sha ? nextEntry.base_sha.slice(0, 10) : '未定'}）\n清单路径：${targetPath}${localHint}`;
      return emitResult({ action: existedIdx >= 0 ? 'updated' : 'added', filePath: targetPath, entry: nextEntry, gitExclude }, text, CLI_EXIT_CODES.OK, { id: nextEntry.id, scope });
    }

    if (subcmd === 'remove') {
      const targetId = args[0];
      if (!targetId) {
        printUsage('remove 子命令需要指定条目 id', stream);
        return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
      }
      const scope = String(flags.scope || 'project').toLowerCase();
      if (scope !== 'project' && scope !== 'global') {
        printUsage(`remove 的 --scope 仅支持 project 或 global，收到：${scope}`, stream);
        return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
      }
      const targetPath = scope === 'global'
        ? getGlobalWatchPath({ tiangongHome })
        : getProjectWatchPath(workspaceRoot);
      const removed = withFileLockSync(`${targetPath}.lock`, () => {
        const existing = readWatchManifestFile(targetPath, { scope });
        const filtered = existing.repos
          .filter((r) => r.id !== targetId)
          .map(({ scope: _s, sourceManifest: _m, readOnly: _r, ...rest }) => rest);
        if (filtered.length === existing.repos.length) return false;
        writeWatchManifestFile(targetPath, filtered);
        return true;
      });
      if (!removed) {
        return emitResult({ removed: false, id: targetId, filePath: targetPath }, `未找到对标条目：${targetId}（${targetPath}）`, CLI_EXIT_CODES.OK_WITH_WARNINGS, { removed: false });
      }
      return emitResult({ removed: true, id: targetId, filePath: targetPath }, `已移除对标条目：${targetId}（清单：${targetPath}）`, CLI_EXIT_CODES.OK, { removed: true, id: targetId });
    }

    if (subcmd === 'mark-checked') {
      const targetId = args[0];
      if (!targetId) {
        printUsage('mark-checked 子命令需要指定条目 id 或 all', stream);
        return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
      }
      const scope = String(flags.scope || 'all').toLowerCase();
      if (!['project', 'global', 'all'].includes(scope)) {
        printUsage(`mark-checked 的 --scope 仅支持 project / global / all，收到：${scope}`, stream);
        return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
      }
      const manifestPaths = [];
      if (scope === 'project' || scope === 'all') manifestPaths.push({ scope: 'project', filePath: getProjectWatchPath(workspaceRoot) });
      if (scope === 'global' || scope === 'all') manifestPaths.push({ scope: 'global', filePath: getGlobalWatchPath({ tiangongHome }) });

      // 先锁外批量拉取远端 HEAD，再短锁内重读合并写回防并发丢更新
      const explicitSha = String(flags.sha || '').trim().toLowerCase();
      const fetchedHeads = new Map();
      if (!explicitSha) {
        for (const mp of manifestPaths) {
          const snapshot = readWatchManifestFile(mp.filePath, { scope: mp.scope });
          if (!snapshot.exists) continue;
          for (const r of snapshot.repos) {
            if (targetId !== 'all' && r.id !== targetId) continue;
            const key = `${r.repo}#${r.branch}`;
            if (!fetchedHeads.has(key)) {
              fetchedHeads.set(key, await fetchRepoHead(r.repo, r.branch, netOpts));
            }
          }
        }
      }

      const adoptAdditions = Array.isArray(flags.adopt) ? flags.adopt.map((s) => String(s).trim()).filter(Boolean) : [];
      const nowIso = new Date().toISOString();
      const updated = [];

      for (const mp of manifestPaths) {
        withFileLockSync(`${mp.filePath}.lock`, () => {
          const manifest = readWatchManifestFile(mp.filePath, { scope: mp.scope });
          if (!manifest.exists) return;
          let changed = false;
          const nextRepos = [];
          for (const r of manifest.repos) {
            const { scope: _s, sourceManifest: _m, readOnly: _ro, ...clean } = r;
            if (targetId !== 'all' && clean.id !== targetId) {
              nextRepos.push(clean);
              continue;
            }
            const head = fetchedHeads.get(`${clean.repo}#${clean.branch}`);
            const newSha = explicitSha || head?.sha || clean.base_sha;
            const newDate = explicitSha ? clean.base_date : (head?.date || clean.base_date);
            const mergedAdopted = [...new Set([...(clean.adopted || []), ...adoptAdditions])];
            const oldSha = clean.base_sha;
            const updatedItem = validateAndNormalizeRepoEntry({
              ...clean,
              base_sha: newSha,
              base_date: newDate,
              last_checked_at: nowIso,
              adopted: mergedAdopted
            });
            nextRepos.push(updatedItem);
            changed = true;
            updated.push({
              id: updatedItem.id,
              scope: manifest.scope,
              repo: updatedItem.repo,
              oldSha,
              newSha
            });
          }
          if (changed) {
            writeWatchManifestFile(manifest.filePath, nextRepos);
          }
        });
      }

      if (updated.length === 0) {
        return emitResult({ updated: [] }, `未匹配到可推进的对标条目：${targetId}`, CLI_EXIT_CODES.OK_WITH_WARNINGS, { updated: 0 });
      }
      const lines = updated.map((u) => `已推进节点 [${u.scope}] ${u.id} (${u.repo})：${u.oldSha ? u.oldSha.slice(0, 10) : '无'} -> ${u.newSha.slice(0, 10)}`);
      return emitResult({ updated }, lines.join('\n'), CLI_EXIT_CODES.OK, { updated: updated.length });
    }

    // 默认子命令：check
    const scope = flags.scope || 'all';
    const extraManifests = splitCommaList(flags.manifest);
    let entries = loadWatchEntries({ scope, workspaceRoot, tiangongHome, extraManifests });
    if (args.length > 0) {
      const wanted = new Set(args);
      entries = entries.filter((e) => wanted.has(e.id));
      if (entries.length === 0) {
        return emitResult(
          { results: [], summary: { total: 0, hasUpdates: 0, noRelevantChanges: 0, upToDate: 0, errors: 0 }, missingIds: args },
          `未找到指定的对标仓库条目：${args.join(', ')}`,
          CLI_EXIT_CODES.OK_WITH_WARNINGS,
          { total: 0, missing: args.length }
        );
      }
    }
    const report = await checkWatchedRepos(entries, {
      ...netOpts,
      includeDiff: Boolean(flags.diff)
    });
    const formatted = formatWatchReport(report, { includeDiff: Boolean(flags.diff) });
    const semanticExit = report.summary.errors > 0
      ? CLI_EXIT_CODES.ERROR
      : (report.summary.hasUpdates > 0 ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK);
    return emitResult(
      { ...report, formatted },
      formatted,
      semanticExit,
      {
        total: report.summary.total,
        updates: report.summary.hasUpdates,
        errors: report.summary.errors
      }
    );
  } catch (err) {
    const errMsg = auditDisplayText(err?.message || String(err), { singleLine: true });
    return emitResult({ error: errMsg }, `对标仓追踪执行失败：${errMsg}`, CLI_EXIT_CODES.ERROR);
  }
}

const isDirect = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirect) {
  runRepoWatchCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
