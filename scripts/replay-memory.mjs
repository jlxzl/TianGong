/**
 * 天工（TianGong）W1 验收③④回放命令（开发与验收工具，不随插件分发）
 *
 *   node scripts/replay-memory.mjs recurrence --snapshot <样本库> --samples <复发样本.json> --out <输出目录>
 *        [--memory-id 25] [--adopted-ms <采纳时间毫秒，缺省取样本 memory.createdMs>] [--app-data-dir <AG 根目录>]
 *        [--config-root <AG 配置目录>] [--work-dir <临时目录>]
 *   node scripts/replay-memory.mjs intents --samples <「记一下」样本.json> --out <输出目录> [--app-data-dir <AG 根目录>] [--work-dir <临时目录>]
 *
 * - recurrence：先把样本库复制到系统临时目录，按产品迁移处理后重建送达索引，再用线上同一套 Hook 函数回放；
 *   样本库、AG 会话 transcript 与会话摘要库只读，所有写入都落在临时目录
 * - intents：没记下的样本经线上兜底补记函数写进临时目录里的收件箱，按入库结果判定
 * - --work-dir 只接受不存在或空的目录（拒绝运行并说明原因）：回放的送达状态、收件箱与线索队列都写在这里，沿用上次的
 *   目录会把上次已送达的记忆当成已送达，结果失真；不传时每次新建唯一的临时目录
 * - 输出 JSON 明细与一份 Markdown 汇总；样本与输出只留在本机，不进提交
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function parseFlags(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (!key.startsWith('--')) continue;
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key.slice(2)] = true;
    } else {
      flags[key.slice(2)] = next;
      i += 1;
    }
  }
  return { command, flags };
}

function requireFlag(flags, name) {
  const v = flags[name];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`缺少参数 --${name}`);
  return resolve(v.trim());
}

function writeOutputs(outDir, base, result, markdown) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${base}.json`), JSON.stringify(result, null, 2) + '\n', 'utf8');
  writeFileSync(join(outDir, `${base}.md`), markdown, 'utf8');
}

/**
 * 回放工作目录：不传 --work-dir 时新建唯一的临时目录；传了则必须不存在或是空目录，否则拒绝运行
 * （在加载回放模块与设置 TIANGONG_HOME 之前调用，拒绝时工作目录里什么都不写）
 */
function prepareWorkDir(flags, prefix) {
  const raw = flags['work-dir'];
  if (typeof raw !== 'string' || !raw.trim()) return mkdtempSync(join(tmpdir(), prefix));
  const dir = resolve(raw.trim());
  if (existsSync(dir)) {
    if (!statSync(dir).isDirectory()) throw new Error(`--work-dir 不是目录：${dir}`);
    if (readdirSync(dir).length > 0) {
      throw new Error(`--work-dir 不是空目录，拒绝回放：${dir}。回放的送达状态、收件箱与线索队列都写在工作目录里，沿用上次的目录会把上次已送达的记忆当成已送达，结果失真；请换一个不存在或空的目录，或不传 --work-dir（每次新建临时目录）`);
    }
  } else {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

async function runRecurrence(flags) {
  const snapshot = requireFlag(flags, 'snapshot');
  const samplesPath = requireFlag(flags, 'samples');
  const outDir = requireFlag(flags, 'out');
  const appDataDir = typeof flags['app-data-dir'] === 'string' ? resolve(flags['app-data-dir']) : join(homedir(), '.gemini', 'antigravity');
  const workDir = prepareWorkDir(flags, 'tg-replay-');
  const memoryId = Number(flags['memory-id'] || 25);

  // 回放只写临时目录：天工目录与插件数据目录都指到工作目录
  process.env.TIANGONG_HOME = join(workDir, 'tiangong-home');
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  const dataDir = join(workDir, 'plugin-data');
  mkdirSync(join(dataDir, 'db'), { recursive: true });
  copyFileSync(snapshot, join(dataDir, 'db', 'evolution.db'));

  const { runProductMigration } = await import('../src/core/product-migration.mjs');
  const { listProjectMemories, rebuildMemoryIndex } = await import('../src/core/evolution-store.mjs');
  const { GLOBAL_MEMORY_INDEX_KEY } = await import('../src/core/evolution-contract.mjs');
  const { loadSettings } = await import('../src/core/settings.mjs');
  const { replayRecurrenceDelivery } = await import('./lib/memory-replay.mjs');

  const sample = JSON.parse(readFileSync(samplesPath, 'utf8'));
  const migration = runProductMigration({ dataDir });
  if (!migration.ok) throw new Error(`产品迁移失败：${migration.error || migration.state}`);
  const workspaces = new Set((sample.events || []).map((e) => e.workspaceHash).filter(Boolean));
  for (const ws of workspaces) rebuildMemoryIndex(ws, { dataDir, stackTags: [] });
  rebuildMemoryIndex(GLOBAL_MEMORY_INDEX_KEY, { dataDir, stackTags: [] });
  const mem = listProjectMemories({ dataDir, ids: [memoryId] })[0] || null;

  const ctx = {
    settings: loadSettings({ dataDir }),
    dataDir,
    appDataDir,
    ...(typeof flags['config-root'] === 'string' ? { agConfigRoot: resolve(flags['config-root']) } : {}),
    scratchDir: join(workDir, 'scratch'),
    now: Date.now()
  };
  const result = replayRecurrenceDelivery({
    sample,
    memoryId,
    ctx,
    ...(flags['adopted-ms'] !== undefined ? { adoptedMs: Number(flags['adopted-ms']) } : {})
  });
  result.memory = mem
    ? { id: mem.id, tier: mem.tier, hosts: mem.hosts, scope: mem.scope, errorCategories: mem.errorCategories, fingerprints: mem.errorSignatures.length }
    : null;
  result.workDir = workDir;

  const lines = [
    `# 验收③ 回放：#${memoryId} 采纳后复发`,
    '',
    `- 复发事件 ${result.totalEvents} 次、会话 ${result.totalSessions} 个（主会话 ${result.mainSessions}、蜂群 worker ${result.workerSessions}）`,
    `- 采纳时间 ${result.adoptedMs ? new Date(result.adoptedMs).toISOString() : '未知（主会话只按出错前的情境提醒判定）'}`,
    `- 逐会话通过 ${result.passedSessions} / ${result.totalSessions}${result.allPassed ? '（全部通过）' : '（未全部通过）'}`,
    `- 迁移后记忆：档位 ${mem?.tier || '?'}、宿主 ${(mem?.hosts || []).join(',') || '无'}、报错类别 ${(mem?.errorCategories || []).join(',') || '无'}`,
    '',
    '| 会话 | 类型 | 复发次数 | 判定依据 | 通过 |',
    '| --- | --- | --- | --- | --- |'
  ];
  for (const s of result.sessions) {
    let basis;
    if (s.kind === 'main') {
      const reminderText = `复发前覆盖 ${s.coveredRecurrences}/${s.recurrences} 次，报错提醒 ${s.reminders.filter((r) => r.fired).length}/${s.reminders.length} 次命中（定位 ${s.reminders.filter((r) => r.located).length} 次，同会话只提醒一次）`;
      basis = s.startedAfterAdoption
        ? `会话开始晚于采纳；开局补注${s.sessionStartIncludes ? '含' : '不含'} #${memoryId}；${reminderText}`
        : `会话开始早于采纳或时间未知，只按出错前的情境提醒判定；${reminderText}`;
    } else {
      const own = s.ownDispatchBeforeRecurrence
        ? `早于首次复发，派给它的那份改写${s.ownDispatchIncluding ? '含' : '不含'} #${memoryId}`
        : (s.ownDispatchFound ? '未能证明采纳早于派工且派工早于首次复发' : (s.ownDispatchUndelivered > 0 ? '有派工但没带上任何记忆' : '未找到'));
      basis = `父会话采纳后 swarm(add) ${s.parentSwarmAddsIncluding}/${s.parentSwarmAdds} 次派出的 worker 全部带上 #${memoryId}（共派出 ${s.parentDispatchedWorkers} 个）；本 worker 派工${own}`;
    }
    lines.push(`| ${s.conversationId.slice(0, 8)} | ${s.kind === 'main' ? '主会话' : 'worker'} | ${s.recurrences} | ${basis} | ${s.pass ? '是' : '否'} |`);
  }
  writeOutputs(outDir, 'w1b-replay-recurrence', result, `${lines.join('\n')}\n`);
  return result;
}

async function runIntents(flags) {
  const samplesPath = requireFlag(flags, 'samples');
  const outDir = requireFlag(flags, 'out');
  const appDataDir = typeof flags['app-data-dir'] === 'string' ? resolve(flags['app-data-dir']) : join(homedir(), '.gemini', 'antigravity');
  const workDir = prepareWorkDir(flags, 'tg-replay-intents-');
  // 兜底提案写进临时目录里的收件箱：天工目录与插件数据目录都指到工作目录
  process.env.TIANGONG_HOME = join(workDir, 'tiangong-home');
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  const dataDir = join(workDir, 'plugin-data');
  mkdirSync(dataDir, { recursive: true });
  const { replayMemoryIntents } = await import('./lib/memory-replay.mjs');
  const sample = JSON.parse(readFileSync(samplesPath, 'utf8'));
  const result = replayMemoryIntents({ sample, appDataDir, dataDir, now: Date.now() + 24 * 3600 * 1000 });
  result.workDir = workDir;
  const lines = [
    '# 验收④ 回放：近 14 天「记一下」',
    '',
    `- 逐条通过 ${result.passed} / ${result.total}${result.allPassed ? '（全部通过）' : '（未全部通过）'}`,
    '- 只认本轮（到下一条用户消息或 10 分钟无新活动为止）参数与成功回执可核对的天工 memory_save / memory_update。带编号调用按编号核对，无编号调用按同批顺序核对。归属未明时等待核验，归属已明但回执未知时兜底入库并留待核验。',
    '- 「原话类别」是原话按兜底补记规则归入的 §2.5 类别，与实际去向不一致的标「待人工对照」。',
    '',
    '| 会话 | 时间 | 识别 | 当轮记下 | 入库 | 去向 | 原话类别 | 通过 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  ];
  const inboxText = { created: '新建', merged: '合并', rejected: '拒收' };
  for (const r of result.results) {
    const category = r.quoteRoute ? `${r.quoteRoute}（${r.quoteRouteLabel}）${r.saved && !r.routeMatchesQuote ? '，待人工对照' : ''}` : '—';
    lines.push(`| ${r.conversationId.slice(0, 8)} | ${r.at} | ${r.detected ? '是' : '否'} | ${r.saved ? '是' : '否'} | ${inboxText[r.inbox] || '—'} | ${r.destination || '—'}${r.review ? '（待核验，' + r.review + '）' : ''} | ${category} | ${r.pass ? '是' : '否'} |`);
  }
  writeOutputs(outDir, 'w1b-replay-intents', result, `${lines.join('\n')}\n`);
  return result;
}

function loadOosSamples(samplesPath) {
  if (!samplesPath) return null;
  const raw = readFileSync(samplesPath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return [];
  if (raw.startsWith('[') || raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : (Array.isArray(parsed.samples) ? parsed.samples : []);
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function runOos(flags) {
  const workDir = prepareWorkDir(flags, 'tg-replay-oos-');
  const outDir = typeof flags.out === 'string' && flags.out.trim() ? resolve(flags.out.trim()) : '';
  const samplesPath = typeof flags.samples === 'string' && flags.samples.trim() ? resolve(flags.samples.trim()) : '';
  const maxFpr = flags['max-fpr'] !== undefined ? Number(flags['max-fpr']) : 0;
  if (!Number.isFinite(maxFpr) || maxFpr < 0 || maxFpr > 1) {
    throw new Error(`参数 --max-fpr 必须为 [0, 1] 区间内的合法数值，收到：${String(flags['max-fpr'])}`);
  }

  process.env.TIANGONG_HOME = join(workDir, 'tiangong-home');
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  const dataDir = join(workDir, 'plugin-data');
  mkdirSync(join(dataDir, 'db'), { recursive: true });

  const { upsertProjectMemory } = await import('../src/core/evolution-store.mjs');
  const { replayOosNegativeSamples } = await import('./lib/memory-replay.mjs');

  let workspaceHash = 'ws-oos-bench';
  if (typeof flags.snapshot === 'string' && flags.snapshot.trim()) {
    copyFileSync(resolve(flags.snapshot.trim()), join(dataDir, 'db', 'evolution.db'));
    workspaceHash = typeof flags['workspace-hash'] === 'string' ? flags['workspace-hash'].trim() : '';
  } else {
    // 零外部依赖内置隔离基线：写入 3 条典型工程记忆，测域外查询是否误召回
    upsertProjectMemory({
      workspaceHash,
      memoryType: 'lesson',
      title: 'skill-audit-cli 静态扫描与 BOM 检查',
      guidance: '编写技能与脚本前核对 UTF-8 无 BOM 与相对路径链接。',
      why: '避免发布包携带坏链接或 BOM 报错',
      howToApply: '运行 node dist/skill-audit-cli.mjs --text 核验'
    }, { dataDir, skipIfLocked: false });
    upsertProjectMemory({
      workspaceHash,
      memoryType: 'project',
      title: 'build-targets 跨宿主覆盖层构建规则',
      guidance: '跨宿主技能差异维护在 scripts/target-overlays 目录并通过 renderSkillForHost 渲染。',
      why: '避免长中文正则替换静默失效',
      howToApply: '每次改完技能运行 npm run build:targets'
    }, { dataDir, skipIfLocked: false });
    upsertProjectMemory({
      workspaceHash,
      memoryType: 'feedback',
      title: 'repo-watch 仅由用户手动触发',
      guidance: '平时调研参考仓库绝不自动加入追踪，仅用户明确要求时登记。',
      why: '避免无意义追踪列表膨胀',
      howToApply: '仅手动执行 /repo-watch 或显式要求时调用 repo-watch-cli'
    }, { dataDir, skipIfLocked: false });
  }

  const samples = loadOosSamples(samplesPath);
  const result = replayOosNegativeSamples({
    dataDir,
    workspaceHash,
    ...(samples ? { samples } : {}),
    maxFpr
  });
  result.workDir = workDir;

  const lines = [
    '# 记忆检索域外（OOS）负样本误召回评测',
    '',
    `- 样本总数：${result.total}，通过（零误命中）：${result.passed}，误命中：${result.falsePositives}，FPR：${(result.fpr * 100).toFixed(1)}%（阈值 <= ${(result.maxFpr * 100).toFixed(1)}%）`,
    '',
    '| 查询词 | 说明 | 命中条数 | 命中编号 | 通过 |',
    '| --- | --- | :-: | --- | :-: |',
    ...result.results.map((r) => `| ${r.query} | ${r.note || '—'} | ${r.hitCount} | ${r.hitIds.join(', ') || '—'} | ${r.pass ? '是' : '否'} |`)
  ];
  const md = `${lines.join('\n')}\n`;
  if (outDir) {
    writeOutputs(outDir, 'w1b-replay-oos', result, md);
  }
  return result;
}

const { command, flags } = parseFlags(process.argv.slice(2));
try {
  let res;
  if (command === 'recurrence') res = await runRecurrence(flags);
  else if (command === 'intents') res = await runIntents(flags);
  else if (command === 'oos') res = await runOos(flags);
  else throw new Error('用法：replay-memory.mjs recurrence|intents|oos [--samples <样本>] [--out <输出目录>] ...');
  const passed = res.passedSessions ?? res.passed;
  const total = res.totalSessions ?? res.total;
  process.stdout.write(`${command}: ${passed}/${total} 通过${res.allPassed ? '' : '（未全部通过）'}\n`);
  process.exitCode = res.allPassed ? 0 : 1;
} catch (err) {
  process.stderr.write(`${String(err?.message || err)}\n`);
  process.exitCode = 2;
}
