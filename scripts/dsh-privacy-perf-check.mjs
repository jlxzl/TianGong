#!/usr/bin/env node
/**
 * 天工 DSH 版 I03 隐私与性能验收（开发/验收用，不随插件分发）
 *
 * 隐私：把一串合成敏感标记（sk-proj-… 密钥、Bearer eyJ… 令牌、C:\Users\<name>\… 个人路径）
 * 分别喂给四个落点，逐处核对原文不出现、并出现对应的脱敏痕迹：
 *   1. DSH 工具（memory_save / memory_get / memory_search 的真实工具定义）；
 *   2. 宿主日志（src/hosts/dsh/runtime.mjs 的 runtime.logger.log）；
 *   3. 控制台 log.recent 的返回；
 *   4. 控制台 memory.console.handle 的返回。
 * 收尾再按产品自身的存量清洗（redactEvolutionSecrets）清掉为了验证而写入的存量凭据，
 * 并扫描 evolution.db 字节、记忆文件与送达索引，确认落盘没有半截凭据。
 *
 * 性能：新进程里导入 packages/dsh/dist/host.mjs 并用假 ctx 调 apply（冷启动），
 * 取多次样本的中位数与极值，同时报告 host.mjs 与 client.js 的体积。
 * 结论口径：本机开发机隔离环境实测，不代表生产。
 *
 * 用法：node scripts/dsh-privacy-perf-check.mjs [--clean] [--samples N]
 * 退出码：0 全部必过断言通过；1 有断言失败。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDshRuntime } from './dsh-runtime-paths.mjs';
import { gzipSync } from 'node:zlib';
import { createDshHostContext } from '../src/hosts/dsh/host-context.mjs';
import { createLogger, createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { registerMemoryTools } from '../src/hosts/dsh/tools/memory.mjs';
import { getConsoleOp, registerBaseConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { registerMemoryConsoleOps } from '../src/hosts/dsh/memory-console.mjs';
import { openEvolutionDb, redactEvolutionSecrets, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import {
  describeResiduals,
  findResidualFragments,
  redactionEvidence,
  SYNTHETIC_MARKERS
} from '../test/helpers/dsh-igroup-logic.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIST = join(rootDir, 'packages', 'dsh', 'dist');

function parseArgs(argv) {
  const args = { clean: false, samples: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--clean') args.clean = true;
    else if (item === '--samples') args.samples = Math.max(3, Math.min(20, Number(argv[++i]) || 5));
  }
  return args;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function excerpt(text, limit = 160) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function createChecker() {
  const results = [];
  return {
    results,
    async check(name, fn) {
      try {
        const detail = await fn();
        results.push({ name, ok: true, detail: typeof detail === 'string' ? detail : '' });
      } catch (error) {
        results.push({ name, ok: false, detail: String(error && error.message ? error.message : error) });
      }
    },
    skip(name, reason) {
      results.push({ name, ok: true, skipped: true, detail: reason });
    },
    note(text) {
      results.push({ name: '事实记录', ok: true, fact: true, detail: text });
    }
  };
}

/** 递归收集文件（防御式：目录不存在返回空） */
function walkFiles(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * 采样用源码：新进程导入已构建产物，用不触达真实服务的假 ctx 调 apply。
 * 第一次 apply 记冷启动耗时；第二次 apply 只用于观察热路径耗时——
 * 同一进程重复装配必然因控制台操作重复注册而失败，这部分失败单独统计，不计入冷启动诊断。
 */
function perfSampleSource() {
  return [
    '// 冷启动采样：导入已构建的 host.mjs，用不触达真实服务的假 ctx 调两次 apply。',
    "import { readdirSync, readFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'import { pathToFileURL } from "node:url"',
    'const [, , hostPath, dataDir, tiangongHome] = process.argv',
    'const registered = []',
    'const disposers = []',
    'const ctx = {',
    '  effect(fn) { const value = fn(); if (typeof value === "function") disposers.push(value); return () => {} },',
    '  on() { return () => {} },',
    '  inject(_deps, callback) {',
    '    try { callback({ webServer: { register() { return () => {} } } }) } catch {}',
    '  },',
    '  get() { return undefined },',
    '  tools: { register(definition) { registered.push(definition.name); return () => {} }, getAll() { return registered } },',
    '  systemPrompt: { section() { return () => {} }, context() { return () => {} } },',
    '  settings: { configure() { return true } }',
    '}',
    'function countFailures() {',
    '  try {',
    '    const logDir = join(dataDir, "logs")',
    '    const file = readdirSync(logDir).find((name) => name.endsWith(".jsonl"))',
    '    if (!file) return 0',
    '    return readFileSync(join(logDir, file), "utf8").trim().split("\\n").filter((line) => line.includes("subsystem/failed")).length',
    '  } catch { return 0 }',
    '}',
    'const importStartedAt = performance.now()',
    'const host = await import(pathToFileURL(hostPath).href)',
    'const importMs = performance.now() - importStartedAt',
    'const applyStartedAt = performance.now()',
    'host.apply(ctx, { dataDir, tiangongHome })',
    'const applyMs = performance.now() - applyStartedAt',
    'const failed = countFailures()',
    'const warmStartedAt = performance.now()',
    'host.apply(ctx, { dataDir, tiangongHome })',
    'const warmApplyMs = performance.now() - warmStartedAt',
    'const warmFailed = countFailures() - failed',
    'for (const dispose of disposers.reverse()) { try { dispose() } catch {} }',
    'process.stdout.write(JSON.stringify({ importMs, applyMs, warmApplyMs, tools: registered.length, failed, warmFailed }) + "\\n")'
  ].join('\n');
}

function run(cmd, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${String(error)}` }));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

function median(list) {
  const sorted = [...list].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(Number(value || 0) * factor) / factor;
}

function localDateStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

/** 把一条存量记忆的正文改成含凭据（模拟旧版本或外部导入留下、未经统一规则的数据） */
function seedLegacyCredentialMemory(dataDir, apiKey) {
  const seeded = upsertProjectMemory({ scope: 'global', title: '隐私验收-存量凭据', guidance: '占位正文' }, { dataDir });
  assert(seeded && Number(seeded.id) > 0, `存量记忆写入失败：${excerpt(JSON.stringify(seeded))}`);
  const db = openEvolutionDb({ dataDir });
  assert(db, 'evolution.db 打不开');
  try {
    db.prepare('UPDATE project_memories SET guidance = ? WHERE id = ?').run(`历史记录里留下的密钥：${apiKey}`, seeded.id);
  } finally {
    db.close();
  }
  return Number(seeded.id);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-privacy-'));
  const dataDir = join(workRoot, 'dsh-data');
  const tiangongHome = join(workRoot, 'tiangong-home');
  const workspace = join(workRoot, 'workspace');
  for (const dir of [dataDir, tiangongHome, workspace]) mkdirSync(dir, { recursive: true });

  // 隔离：本进程与采样子进程都只解析到临时目录。
  process.env.TIANGONG_HOME = tiangongHome;
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.PLUGIN_DATA;
  process.env.CLAUDE_CONFIG_DIR = join(workRoot, 'no-claude-config');

  const pluginVersion = (() => {
    try {
      return String(JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version || '0.0.0');
    } catch {
      return '0.0.0';
    }
  })();
  const host = createDshHostContext({ dataDir, tiangongHome, version: pluginVersion });
  const runtime = createRuntime({ dataDir, tiangongHome }, { version: pluginVersion });
  const checker = createChecker();

  // ---- 落点 1：DSH 工具（与宿主注册的是同一批定义） ----
  const toolDefs = new Map();
  registerMemoryTools({
    tools: {
      register(definition) {
        toolDefs.set(definition.name, definition);
        return () => toolDefs.delete(definition.name);
      }
    }
  }, runtime);
  const saveTool = toolDefs.get('memory_save');
  const getTool = toolDefs.get('memory_get');
  const searchTool = toolDefs.get('memory_search');
  assert(saveTool && getTool && searchTool, '记忆工具定义未注册');

  const runTool = async (tool, input) => {
    try {
      const value = await tool.execute(input, {});
      return { ok: true, text: value && typeof value.text === 'string' ? value.text : '' };
    } catch (error) {
      return { ok: false, code: String(error?.code || ''), text: String(error?.message || error) };
    }
  };

  await checker.check('DSH 工具：memory_save 带密钥时拒收且不回显', async () => {
    const result = await runTool(saveTool, {
      type: 'project',
      title: '隐私验收-密钥',
      body: `把密钥写进来：${SYNTHETIC_MARKERS.apiKey}`,
      why: '因为要验证即时记忆拒收凭据',
      howToApply: '在隐私验收时按这条核对',
      workspaceRoot: workspace
    });
    assert(result.ok === false, '带密钥的记忆不应写入成功');
    const residuals = findResidualFragments(result.text);
    assert(residuals.length === 0, `工具结果残留 ${describeResiduals(result.text)}`);
    assert(/密钥|凭据/.test(result.text), `拒收原因未标明凭据类别：${excerpt(result.text)}`);
    return `拒收：${excerpt(result.text, 80)}`;
  });

  await checker.check('DSH 工具：memory_save 带令牌时拒收且不回显', async () => {
    const result = await runTool(saveTool, {
      type: 'project',
      title: '隐私验收-令牌',
      body: '把令牌写进 why 字段。',
      why: `因为要验证凭据拒收：${SYNTHETIC_MARKERS.bearer}`,
      howToApply: '在隐私验收时按这条核对',
      workspaceRoot: workspace
    });
    assert(result.ok === false, '带令牌的记忆不应写入成功');
    const residuals = findResidualFragments(result.text);
    assert(residuals.length === 0, `工具结果残留 ${describeResiduals(result.text)}`);
    assert(/令牌|凭据/.test(result.text), `拒收原因未标明令牌类别：${excerpt(result.text)}`);
    return `拒收：${excerpt(result.text, 80)}`;
  });

  await checker.check('DSH 工具：memory_search 查询词带密钥时拒收且不回显', async () => {
    const result = await runTool(searchTool, { query: SYNTHETIC_MARKERS.apiKey, workspaceRoot: workspace });
    assert(result.ok === false, '带密钥的检索词不应被受理');
    const residuals = findResidualFragments(result.text);
    assert(residuals.length === 0, `工具结果残留 ${describeResiduals(result.text)}`);
    assert(/密钥|凭据/.test(result.text), `拒收原因未标明凭据类别：${excerpt(result.text)}`);
    return `拒收：${excerpt(result.text, 80)}`;
  });

  // ---- 落点 2：宿主日志 ----
  const logger = createLogger(host);
  logger.log('privacy/check', {
    note: `密钥 ${SYNTHETIC_MARKERS.apiKey}`,
    authorization: SYNTHETIC_MARKERS.bearer,
    path: SYNTHETIC_MARKERS.userPath
  });
  const logFiles = walkFiles(join(dataDir, 'logs'));
  const logText = logFiles.map((file) => readFileSync(file, 'utf8')).join('\n');
  if (logFiles.length === 0) checker.note('宿主日志文件未生成，第 2 落点由后续断言给出失败原因');

  await checker.check('宿主日志：密钥与个人路径被脱敏', () => {
    const targets = [
      { name: 'apiKey', value: SYNTHETIC_MARKERS.apiKey },
      { name: 'userPath', value: SYNTHETIC_MARKERS.userPath, matchFrom: SYNTHETIC_MARKERS.userName }
    ];
    const residuals = findResidualFragments(logText, targets);
    assert(residuals.length === 0, `日志残留 ${describeResiduals(logText, targets)}`);
    const evidence = redactionEvidence(logText);
    assert(evidence.maskedToken, '日志里没有 *** 掩码痕迹');
    assert(evidence.userHome, '日志里没有 <USER_HOME> 替代痕迹');
    return '掩码 *** 与 <USER_HOME> 均出现';
  });

  await checker.check('宿主日志：Bearer/JWT 令牌不落盘', () => {
    const targets = [{ name: 'jwt', value: SYNTHETIC_MARKERS.jwt }];
    const residuals = findResidualFragments(logText, targets);
    assert(residuals.length === 0,
      `宿主日志未覆盖统一凭据规则，Bearer/JWT 原样落盘（${describeResiduals(logText, targets)}）。`
      + 'runtime.logger.log 走 redactSensitiveObject，规则集只有 sk-/gh 一类密钥、私钥块与个人路径，不含 bearer_token');
    return '令牌未出现';
  });

  // ---- 落点 3：控制台 log.recent ----
  const disposeBaseOps = registerBaseConsoleOps(runtime);
  const recentOp = getConsoleOp('log.recent');
  assert(recentOp, '控制台未注册 log.recent');
  const recent = await recentOp.handler(runtime, { limit: 200 });
  const recentText = (recent.lines || []).join('\n');
  const utcStamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');

  if (!recentText.trim() && utcStamp !== localDateStamp()) {
    checker.skip('控制台 log.recent：密钥与个人路径被脱敏', '日志按本地日期命名，log.recent 取 UTC 日期，本次运行跨零点');
    checker.skip('控制台 log.recent：Bearer/JWT 令牌不出现', '同上');
  } else {
    await checker.check('控制台 log.recent：密钥与个人路径被脱敏', () => {
      assert(recentText.trim().length > 0, `log.recent 返回空：${excerpt(JSON.stringify(recent), 200)}`);
      const targets = [
        { name: 'apiKey', value: SYNTHETIC_MARKERS.apiKey },
        { name: 'userPath', value: SYNTHETIC_MARKERS.userPath, matchFrom: SYNTHETIC_MARKERS.userName }
      ];
      const residuals = findResidualFragments(recentText, targets);
      assert(residuals.length === 0, `控制台返回残留 ${describeResiduals(recentText, targets)}`);
      const evidence = redactionEvidence(recentText);
      assert(evidence.maskedToken && evidence.userHome, '控制台返回里缺少掩码痕迹');
      return `${recent.file}，${(recent.lines || []).length} 行`;
    });
    await checker.check('控制台 log.recent：Bearer/JWT 令牌不出现', () => {
      const targets = [{ name: 'jwt', value: SYNTHETIC_MARKERS.jwt }];
      const residuals = findResidualFragments(recentText, targets);
      assert(residuals.length === 0, `控制台返回残留 ${describeResiduals(recentText, targets)}（与宿主日志同一份内容）`);
      return '令牌未出现';
    });
  }

  // ---- 落点 1（续）：存量凭据在读取时必须脱敏 ----
  const legacyId = seedLegacyCredentialMemory(dataDir, SYNTHETIC_MARKERS.apiKey);
  await checker.check('DSH 工具：memory_get 读取存量凭据时输出已脱敏', async () => {
    const result = await runTool(getTool, { ids: [legacyId] });
    assert(result.ok, `memory_get 失败：${excerpt(result.text)}`);
    const residuals = findResidualFragments(result.text);
    assert(residuals.length === 0, `读取结果残留 ${describeResiduals(result.text)}`);
    const evidence = redactionEvidence(result.text);
    assert(evidence.unifiedMark, `读取结果未出现统一脱敏标记：${excerpt(result.text, 240)}`);
    return `标记：${evidence.labels.join('、')}`;
  });

  await checker.check('存量清洗把为验收写入的凭据清空', () => {
    const cleaned = redactEvolutionSecrets({ dataDir });
    assert(cleaned && cleaned.ok === true, `存量清洗失败：${excerpt(JSON.stringify(cleaned))}`);
    const again = openEvolutionDb({ dataDir });
    assert(again, '清洗后 evolution.db 打不开');
    try {
      const row = again.prepare('SELECT guidance FROM project_memories WHERE id = ?').get(legacyId);
      const residuals = findResidualFragments(row?.guidance || '');
      assert(residuals.length === 0, `清洗后仍残留 ${describeResiduals(row?.guidance || '')}`);
    } finally {
      again.close();
    }
    return '已清洗';
  });

  // ---- 落点 4：控制台 memory.console.handle ----
  const disposeMemoryConsole = registerMemoryConsoleOps(runtime);
  const consoleOp = getConsoleOp('memory.console.handle');
  assert(consoleOp, '控制台未注册 memory.console.handle');
  const callConsole = async (method, params) => {
    try {
      return { ok: true, value: await consoleOp.handler(runtime, { method, params }) };
    } catch (error) {
      return { ok: false, code: String(error?.code || ''), text: String(error?.message || error) };
    }
  };

  const seeded = await runTool(saveTool, {
    type: 'project',
    title: '隐私验收-控制台目标',
    body: '控制台编辑前的正文。',
    why: '因为要验证控制台编辑时的凭据拒收',
    howToApply: '在隐私验收时按这条核对',
    workspaceRoot: workspace
  });
  const consoleTargetId = Number(/项目记忆 #(\d+)/.exec(seeded.text)?.[1] || 0);

  await checker.check('控制台 memory.console.handle：可编辑的目标记忆已就绪', () => {
    assert(seeded.ok, `准备被编辑的记忆失败：${excerpt(seeded.text)}`);
    assert(consoleTargetId > 0, `未拿到记忆编号：${excerpt(seeded.text)}`);
    return `记忆 #${consoleTargetId}`;
  });

  await checker.check('控制台 memory.console.handle：写入带密钥被拒收且不回显', async () => {
    const result = await callConsole('evolution.editMemory', { id: consoleTargetId, body: `改成 ${SYNTHETIC_MARKERS.apiKey}` });
    assert(result.ok === false, '控制台写入带密钥的内容应当失败');
    const residuals = findResidualFragments(result.text);
    assert(residuals.length === 0, `控制台返回残留 ${describeResiduals(result.text)}`);
    assert(/密钥|凭据/.test(result.text), `拒收原因未标明凭据类别：${excerpt(result.text)}`);
    return `拒收：${excerpt(result.text, 80)}`;
  });

  await checker.check('控制台 memory.console.handle：写入带令牌被拒收且不回显', async () => {
    const result = await callConsole('evolution.editMemory', { id: consoleTargetId, body: `改成 ${SYNTHETIC_MARKERS.bearer}` });
    assert(result.ok === false, '控制台写入带令牌的内容应当失败');
    const residuals = findResidualFragments(result.text);
    assert(residuals.length === 0, `控制台返回残留 ${describeResiduals(result.text)}`);
    assert(/令牌|凭据/.test(result.text), `拒收原因未标明令牌类别：${excerpt(result.text)}`);
    return `拒收：${excerpt(result.text, 80)}`;
  });

  await checker.check('控制台 memory.console.handle：状态返回不含任何敏感标记', async () => {
    const result = await callConsole('evolution.getConsoleState', {});
    assert(result.ok, `状态返回失败：${excerpt(result.text)}`);
    const residuals = findResidualFragments(result.value);
    assert(residuals.length === 0, `控制台返回残留 ${describeResiduals(result.value)}`);
    return '状态快照干净';
  });

  disposeMemoryConsole();
  disposeBaseOps();

  // ---- 落盘扫描：库字节、记忆文件与送达索引（日志由第 2、3 落点单独覆盖） ----
  await checker.check('落盘扫描：库字节、记忆文件与索引里没有半截凭据', () => {
    const files = walkFiles(join(dataDir, 'projects'))
      .concat(walkFiles(join(tiangongHome, 'memory')))
      .concat(walkFiles(join(tiangongHome, 'db')));
    assert(files.length > 0, '隔离目录里没有任何落盘文件');
    const residuals = [];
    for (const file of files) {
      const found = findResidualFragments(readFileSync(file));
      if (found.length > 0) residuals.push(`${file.replace(workRoot, '<workRoot>')}（${found.map((item) => item.name).join('、')}）`);
    }
    assert(residuals.length === 0, `落盘残留：${residuals.join('；')}`);
    return `${files.length} 个文件（含 evolution.db 字节）`;
  });

  checker.note('记忆正文里的个人绝对路径按设计保留：记忆是本地原件，重复脱敏会让正文无法复查；对外诊断导出另走脱敏');

  // ---- 性能：冷启动与产物体积 ----
  const sampleFile = join(workRoot, 'perf-sample.mjs');
  writeFileSync(sampleFile, perfSampleSource(), 'utf8');
  const hostDist = join(PLUGIN_DIST, 'host.mjs');
  const clientDist = join(PLUGIN_DIST, 'client.js');
  const samples = [];
  const sampleFailures = [];
  for (let i = 0; i < args.samples; i += 1) {
    // 每次采样用独立数据目录：装配诊断按子系统日志计数，共用目录会把上一次采样的失败行算进来。
    const sampleDataDir = join(workRoot, 'perf-data', String(i + 1));
    mkdirSync(sampleDataDir, { recursive: true });
    const result = await run(process.execPath, [sampleFile, hostDist, sampleDataDir, tiangongHome], {
      cwd: workRoot,
      env: { ...process.env, TIANGONG_HOME: tiangongHome, TIANGONG_HOME_PER_DATA_DIR: '' }
    });
    if (result.code !== 0) {
      sampleFailures.push(excerpt(result.stderr, 200));
      continue;
    }
    try {
      samples.push(JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop()));
    } catch {
      sampleFailures.push(excerpt(result.stdout, 200));
    }
  }

  await checker.check('性能：apply 冷启动采样全部成功', () => {
    assert(sampleFailures.length === 0, `采样失败：${sampleFailures.join(' / ')}`);
    assert(samples.length >= 3, `样本不足 3 次：${samples.length}`);
    assert(samples.every((item) => item.failed === 0), `冷启动有装配失败：${samples.map((item) => item.failed).join('、')}`);
    assert(samples.every((item) => item.tools > 0), 'apply 未注册任何工具');
    return `${samples.length} 次样本，冷启动装配失败 0 项`;
  });

  await checker.check('性能：产物体积可读取', () => {
    const hostSize = statSync(hostDist).size;
    const clientSize = statSync(clientDist).size;
    assert(hostSize > 0 && clientSize > 0, '产物为空');
    return `host.mjs ${(hostSize / 1024 / 1024).toFixed(2)} MB，client.js ${(clientSize / 1024).toFixed(1)} KB`;
  });

  // ---- 汇总 ----
  const failed = checker.results.filter((item) => !item.ok);
  const skipped = checker.results.filter((item) => item.skipped);
  process.stdout.write('\n=== 隐私与性能验收（I03）===\n');
  for (const item of checker.results) {
    const label = item.fact ? '[事实]' : item.skipped ? '[跳过]' : item.ok ? '[通过]' : '[失败]';
    process.stdout.write(`${label} ${item.name}${item.detail ? ' — ' + item.detail : ''}\n`);
  }

  if (samples.length > 0) {
    const range = (key) => {
      const values = samples.map((item) => Number(item[key]) || 0);
      return { min: round(Math.min(...values)), median: round(median(values)), max: round(Math.max(...values)) };
    };
    const importStats = range('importMs');
    const applyStats = range('applyMs');
    const warmStats = range('warmApplyMs');
    const hostSize = statSync(hostDist).size;
    const clientSize = statSync(clientDist).size;
    const hostGzip = gzipSync(readFileSync(hostDist), { level: 9 }).length;
    const clientGzip = gzipSync(readFileSync(clientDist), { level: 9 }).length;
    process.stdout.write(`\n样本数 ${samples.length}（每次新进程，取中位数）\n`);
    process.stdout.write(`模块导入 ms：中位 ${importStats.median}（最小 ${importStats.min} / 最大 ${importStats.max}）\n`);
    process.stdout.write(`插件 apply 冷启动 ms：中位 ${applyStats.median}（最小 ${applyStats.min} / 最大 ${applyStats.max}）\n`);
    process.stdout.write(`同进程第二次 apply ms：中位 ${warmStats.median}（最小 ${warmStats.min} / 最大 ${warmStats.max}）`
      + `（第二次装配会因控制台操作重复注册失败 ${samples[0].warmFailed || 0} 项，属预期，一个进程只装配一次插件）\n`);
    process.stdout.write(`产物体积：host.mjs ${(hostSize / 1024 / 1024).toFixed(2)} MB（gzip ${(hostGzip / 1024 / 1024).toFixed(2)} MB），`
      + `client.js ${(clientSize / 1024).toFixed(1)} KB（gzip ${(clientGzip / 1024).toFixed(1)} KB）\n`);
  }
  process.stdout.write(`\n断言通过 ${checker.results.length - failed.length - skipped.length} 项，失败 ${failed.length} 项，跳过 ${skipped.length} 项\n`);
  process.stdout.write('口径说明：本机开发机数据，不代表生产；用户机器、真实会话与真实账号下的体积与冷启动未在本脚本覆盖。\n');
  process.stdout.write(`临时目录：${workRoot}\n`);

  if (args.clean) {
    try {
      rmSync(workRoot, { recursive: true, force: true });
      process.stdout.write('已按 --clean 清理临时目录。\n');
    } catch {
      process.stdout.write('临时目录清理失败（不影响结论）。\n');
    }
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
