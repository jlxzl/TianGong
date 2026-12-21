// 仅记录开发机测试元数据，不写插件数据目录，也不保存测试输出、堆栈或环境变量。
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const firstBudget = 30_000;
const directory = '.test-profile';
const keep = 40;
const validMs = n => Number.isFinite(n) && n >= 0;
const seconds = ms => (ms / 1000).toFixed(2) + 's';
const newest = root => readdirSync(join(root, directory))
  .filter(name => /^\d{13}-\d+\.json$/.test(name)).sort().reverse();

export function readHistory(root = process.cwd()) {
  const records = [];
  let names;
  try { names = newest(root); } catch { return records; }
  for (const name of names.slice(0, keep)) {
    try {
      const row = JSON.parse(readFileSync(join(root, directory, name), 'utf8'));
      if (row.version === 1 && validMs(row.elapsedMs) && validMs(row.buildMs) &&
          ['full', 'quick', 'related', 'first', 't2'].includes(row.mode) && row.files &&
          Object.values(row.files).every(validMs) && Array.isArray(row.cases) &&
          row.cases.every(item => validMs(item.ms))) records.push(row);
    } catch { /* 不让残缺历史影响本轮选测。 */ }
  }
  return records;
}

export function saveProfile(row, root = process.cwd()) {
  const dir = join(root, directory);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${Date.now()}-${process.pid}.json`);
  writeFileSync(file + '.tmp', JSON.stringify({ ...row, version: 1 }), 'utf8');
  renameSync(file + '.tmp', file);
  for (const old of newest(root).slice(keep)) {
    try { unlinkSync(join(dir, old)); } catch { /* 并发清理不影响结果。 */ }
  }
}

// 近期三次通过记录的中位数。传 targetWorkers 时优先同并发档校准样本，防高并发旧记录或跨平台档位互相遮蔽。
export function estimates(history, { targetWorkers = null, maxWorkers = 8 } = {}) {
  const calibrated = new Map();
  const fallback = new Map();
  const hasTarget = Number.isSafeInteger(targetWorkers) && targetWorkers >= 1;
  for (const row of history) {
    if (!row.success || !row.files) continue;
    const validWorkers = Number.isSafeInteger(row.workers) && row.workers >= 1;
    const isCalibrated = validWorkers && (hasTarget ? row.workers === targetWorkers : row.workers <= maxWorkers);
    const target = isCalibrated ? calibrated : fallback;
    for (const [file, ms] of Object.entries(row.files)) {
      if (!target.has(file)) target.set(file, []);
      const list = target.get(file);
      if (list.length < 3) list.push(ms);
    }
  }
  const merged = new Map();
  const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  for (const [file, list] of fallback) merged.set(file, median(list));
  for (const [file, list] of calibrated) merged.set(file, median(list));
  return merged;
}

export function observeTests(stream, batch, profile) {
  const files = new Set(batch);
  const local = file => relative(process.cwd(), file).replaceAll('\\', '/');
  // 外层 FileTest 的 complete 计入进程启动和退出，不能把并行子用例耗时相加。
  stream.on('test:complete', ({ name, file, details }) => {
    if (file && files.has(name) && name === local(file) && validMs(details.duration_ms)) {
      profile.files[name] = details.duration_ms;
    }
  });
  // 部分 Node 版本只上报子进程自己的 summary。
  stream.on('test:summary', ({ file, duration_ms }) => {
    if (file && files.has(local(file)) && validMs(duration_ms)) profile.files[local(file)] ??= duration_ms;
  });
  const record = ({ file, line, name, details }) => {
    const ms = details.duration_ms;
    if (!file || !files.has(local(file)) || files.has(name) || details.type === 'suite' || !validMs(ms)) return;
    profile.cases.push({ file: local(file), line, name: name.slice(0, 100), ms });
    profile.cases.sort((a, b) => b.ms - a.ms);
    profile.cases.length = Math.min(profile.cases.length, 10);
  };
  stream.on('test:pass', record);
  stream.on('test:fail', record);
}

export function report(history, limit = 10) {
  const [row, ...prior] = history;
  if (!row) return '暂无测试耗时记录。请先用 Node 24+ 运行测试（不附加自定义报告器）。';
  const baseline = estimates(prior, Number.isSafeInteger(row.workers) ? { targetWorkers: row.workers } : {});
  const files = Object.entries(row.files).sort((a, b) => b[1] - a[1]);
  const lines = [`[测试画像] ${row.mode} ${row.success ? '通过' : '失败'} · 总计 ${seconds(row.elapsedMs)}（含构建 ${seconds(row.buildMs)} 和启动）· 文件计时 ${files.length}/${row.count}`];
  if (files.length < row.count) lines.push('文件计时不完整，仅使用收到的 Node 事件。');
  if (row.mode === 'first') lines.push(`首轮预算 ${seconds(firstBudget)}：${row.elapsedMs > firstBudget ? '超预算 ' + seconds(row.elapsedMs - firstBudget) : '预算内'}，不代表全量通过。`);
  for (const mode of new Set(history.map(item => item.mode))) {
    const rows = history.filter(item => item.mode === mode).slice(0, 5).reverse();
    const trend = rows.map(item => {
      const status = item.success ? '' : '失败';
      const over = mode === 'first' && item.elapsedMs > firstBudget ? '超预算' : '';
      return `${seconds(item.elapsedMs)}/${item.count}${status}${over}`;
    });
    lines.push(`${mode} 趋势（耗时/文件数，由旧到新）：` + trend.join(' → '));
  }
  lines.push('慢文件（相对近期中位数）：');
  for (const [file, ms] of files.slice(0, limit)) {
    const old = baseline.get(file);
    lines.push(`  ${seconds(ms)} ${file}` + (old ? ` ${ms >= old ? '+' : ''}${Math.round((ms / old - 1) * 100)}%` : ' 首次采样'));
  }
  lines.push('慢用例：');
  for (const item of row.cases.slice(0, limit)) lines.push(`  ${seconds(item.ms)} ${item.file}:${item.line ?? 1} ${item.name}`);
  return lines.join('\n');
}
