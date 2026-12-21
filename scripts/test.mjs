import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { pipeline } from 'node:stream/promises';
import { PassThrough } from 'node:stream';
import { batches, planTests, pools, workers } from './test-plan.mjs';
import { estimates, observeTests, readHistory, report, saveProfile } from './test-profile.mjs';

const args = process.argv.slice(2);
const history = readHistory();
if (args.includes('--profile')) {
  console.log(report(history));
} else {
  const mode = args.includes('--first') ? 'first'
    : args.includes('--related') ? 'related'
      : args.includes('--quick') ? 'quick'
        : args.includes('--t2') ? 't2'
          : 'full';
  const rest = args.filter(arg => !['--quick', '--related', '--first', '--t2', '--list'].includes(arg));
  const byPath = mode === 'related' || mode === 'first';
  const { files, reason, remaining } = await planTests({ mode, paths: byPath ? rest : [], history });
  console.log('[TianGong test] ' + reason + ' · ' + files.length + ' 个文件');
  if (remaining) {
    console.log('[TianGong test] 首轮范围：\n' + files.join('\n'));
    console.log('[TianGong test] 待补验清单：\n' + (remaining.join('\n') || '关联范围无剩余文件'));
    console.log('[TianGong test] 完整验证：npm run build && npm test。首轮不能代替验收。');
  } else if (args.includes('--list')) console.log(files.join('\n'));
  if (!args.includes('--list')) await execute(mode, files, byPath ? [] : rest);
}

async function execute(mode, files, options) {
  if (!files.length) {
    process.exitCode = 1;
    console.error('[TianGong test] 未匹配到任何可执行测试文件，拒绝空跑通过。');
    return;
  }
  // performance.now() 从当前 Node 启动计时，包括模块加载、Git 扫描、选测、构建和测试进程启动。
  const profile = { mode, count: files.length, workers, buildMs: 0, files: {}, cases: [] };
  // 全量发版流程已先构建 AG。局部回归自行刷新产物，防止读到上次开发的旧包。
  if (mode !== 'full' || !existsSync('dist/hook-dispatch.mjs')) {
    const started = performance.now();
    const status = runNode(['scripts/build.mjs']);
    profile.buildMs = performance.now() - started;
    if (status !== 0) {
      process.exitCode = status;
      console.error('[TianGong test] 构建失败，未执行任何测试。');
      return finish(profile);
    }
  }
  const costs = estimates(history, { targetWorkers: workers });
  const groups = batches(files, costs);
  const preload = ['--import', './test/helpers/isolate-tiangong-home.mjs'];
  // 自定义 Node 选项、报告器和旧版 Node 保留原生 CLI 行为，不能将其局部结果计入历史。
  const cli = options.length || process.env.NODE_OPTIONS?.includes('--test-') || Number(process.versions.node.split('.')[0]) < 24;
  const total = { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const [index, batch] of groups.entries()) {
    if (groups.length > 1) console.log('[TianGong test] 第 ' + (index + 1) + '/' + groups.length + ' 批');
    const queues = pools(batch, costs);
    if (cli) {
      const status = runNode(['--test', '--test-concurrency=' + queues[0].concurrency, ...preload, ...options, ...batch]);
      if (status !== 0) process.exitCode = status;
      continue;
    }
    // 两队共享总并发额度；仅在同一批内并行，绝不与全新环境独占批重叠。
    if (queues.length > 1) console.log(`[TianGong test] 重任务和普通任务各自汇总，并发 ${queues.map(q => q.concurrency).join(' + ')}`);
    // 同时执行但按队列成组输出：不能把两套用例交错后接到同一份 Node 汇总前。
    // 普通队列实时展示，较小的重队列先缓冲，避免 stdout 关闭或丢失尾部诊断。
    const held = [];
    await Promise.all(queues.map(async (queue, index) => {
      const stream = run({ ...queue, execArgv: preload });
      observeTests(stream, queue.files, profile);
      let summary;
      stream.on('test:summary', data => {
        if (!data.file) summary = data;
      });
      if (index === 0 && queues.length > 1) {
        const buffer = new PassThrough();
        buffer.on('data', chunk => held.push(chunk));
        await pipeline(stream, new spec(), buffer);
      } else await pipeline(stream, new spec(), process.stdout, { end: false });
      if (!summary) throw new Error('未收到测试批次汇总');
      if (!summary.success) process.exitCode = 1;
      for (const key of Object.keys(total)) total[key] += summary.counts[key];
    }));
    for (const chunk of held) process.stdout.write(chunk);
  }
  if (cli) {
    console.log('[TianGong test] 原生 CLI 模式，不采集文件耗时。');
    if (mode === 'first') console.log(report([{ ...profile, success: !process.exitCode, elapsedMs: performance.now() }]));
    return;
  }
  console.log(`[TianGong test] 合计 ${total.tests} 条，通过 ${total.passed}，失败 ${total.failed}，取消 ${total.cancelled}，跳过 ${total.skipped}，待办 ${total.todo}，耗时 ${(performance.now() / 1000).toFixed(1)} 秒`);
  finish(profile);
}

function finish(profile) {
  profile.elapsedMs = performance.now();
  profile.success = !process.exitCode;
  console.log(report([profile, ...history], 3));
  try { saveProfile(profile); }
  catch (error) { console.warn('[TianGong test] 耗时历史未保存：' + error.message); }
}

function runNode(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
