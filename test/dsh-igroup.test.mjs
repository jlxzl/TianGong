/**
 * I 组验收的纯逻辑单测（不启动宿主进程）：
 * - 两条验收脚本存在、可解析、UTF-8 无 BOM；
 * - 合成敏感标记在统一凭据规则与通用脱敏里各自的覆盖范围；
 * - 跨端读取：同一共享天工库 + 两个独立插件数据目录时的「索引按端存放」与「重建后可送达」；
 * - 宿主标识过滤与记忆原件落点。
 *
 * 真实宿主通道（DSH 会话语义）由 scripts/dsh-cross-host-check.mjs 覆盖，
 * 本文件只锁住脱敏口径与跨端读取的纯逻辑，避免这两块随共享核心演进静默失效。
 */

import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectCredentialLabel, redactCredentials, redactCredentialText, redactCredentialsDeep, redactSensitiveText } from '../src/core/privacy-redact.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { readMemoryIndexForHook } from '../src/modules/quota-guard/memory-delivery-index.mjs';
import {
  clearHostIndex,
  crossHostRead,
  deliveredText,
  describeResiduals,
  findResidualFragments,
  hostIndexPath,
  RESIDUAL_TARGETS,
  rebuildHostIndex,
  SYNTHETIC_MARKERS,
  writeProjectMemory
} from './helpers/dsh-igroup-logic.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = ['scripts/dsh-cross-host-check.mjs', 'scripts/dsh-privacy-perf-check.mjs'];
const COVERAGE_DOC = 'docs/plans/dsh-coverage.md';

// 本文件用「一个共享天工库 + 多个独立插件数据目录」的形态验证跨端读取，
// 因此显式关掉按数据目录嵌套天工目录的开关；共享天工目录仍是预载给的隔离临时目录。
process.env.TIANGONG_HOME_PER_DATA_DIR = '';

function tempRoot(t, tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-igroup-${tag}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t, tag) {
  const root = tempRoot(t, tag);
  const tiangongHome = resolveTiangongHomeForData({ dataDir: join(root, 'unused') });
  const writerDataDir = join(root, 'writer-data');
  const readerDataDir = join(root, 'reader-data');
  const workspace = join(root, 'workspace');
  for (const dir of [writerDataDir, readerDataDir, workspace]) mkdirSync(dir, { recursive: true });
  return { root, tiangongHome, writerDataDir, readerDataDir, workspace };
}

test('两条验收脚本存在、可解析且为 UTF-8 无 BOM', () => {
  for (const relative of SCRIPTS) {
    const full = join(rootDir, relative);
    assert.ok(existsSync(full), `${relative} 不存在`);
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    const bytes = readFileSync(full);
    assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${relative} 带 BOM`);
    assert.deepEqual(Buffer.from(bytes.toString('utf8'), 'utf8'), bytes, `${relative} 不是合法 UTF-8`);
    assert.ok(bytes.includes(Buffer.from('不代表生产')), `${relative} 缺少性能口径说明`);
  }
});

test('覆盖率记录里登记了两条验收命令', () => {
  const text = readFileSync(join(rootDir, COVERAGE_DOC), 'utf8');
  assert.ok(text.includes('node scripts/dsh-cross-host-check.mjs'), '未登记跨端验收命令');
  assert.ok(text.includes('node scripts/dsh-privacy-perf-check.mjs'), '未登记隐私与性能验收命令');
});

test('合成标记的形状与规则口径一致', () => {
  assert.equal(detectCredentialLabel(SYNTHETIC_MARKERS.apiKey), '密钥');
  assert.equal(detectCredentialLabel(SYNTHETIC_MARKERS.bearer), '令牌');
  assert.equal(detectCredentialLabel(SYNTHETIC_MARKERS.userPath), '', '个人路径不是凭据，由路径规则单独处理');
});

test('统一凭据规则：密钥与令牌替换为脱敏标记且不留残片', () => {
  for (const marker of [SYNTHETIC_MARKERS.apiKey, SYNTHETIC_MARKERS.bearer]) {
    const result = redactCredentials(`前缀 ${marker} 后缀`);
    assert.ok(result.count > 0, '未识别出凭据');
    assert.ok(result.text.includes('[已脱敏:'), `未出现统一脱敏标记：${result.text}`);
    assert.equal(describeResiduals(result.text, [{ name: 'marker', value: marker }]), '', '仍残留凭据片段');
  }
  assert.equal(findResidualFragments(redactCredentialText(SYNTHETIC_MARKERS.apiKey)).length, 0);
  const deep = redactCredentialsDeep({ a: SYNTHETIC_MARKERS.apiKey, b: [SYNTHETIC_MARKERS.bearer] }).value;
  assert.equal(findResidualFragments(deep).length, 0);
  assert.ok(JSON.stringify(deep).includes('[已脱敏:'), '深度脱敏未出现标记');
});

test('通用脱敏：密钥换成掩码、个人路径换成 USER_HOME', () => {
  const text = `密钥 ${SYNTHETIC_MARKERS.apiKey}，路径 ${SYNTHETIC_MARKERS.userPath}`;
  const redacted = redactSensitiveText(text);
  const targets = [
    { name: 'apiKey', value: SYNTHETIC_MARKERS.apiKey },
    { name: 'userPath', value: SYNTHETIC_MARKERS.userPath, matchFrom: SYNTHETIC_MARKERS.userName }
  ];
  assert.equal(describeResiduals(redacted, targets), '', '通用脱敏仍残留片段');
  assert.ok(redacted.includes('***'), '未出现掩码');
  assert.ok(redacted.includes('<USER_HOME>'), '未出现 <USER_HOME>');
});

test('跨端读取：索引按端存放，重建后能读到另一端写入的项目经验', (t) => {
  const ctx = fixture(t, 'cross');
  const title = '单测跨端记忆-写入端';
  const saved = writeProjectMemory({
    dataDir: ctx.writerDataDir,
    tiangongHome: ctx.tiangongHome,
    workspaceRoot: ctx.workspace,
    title,
    body: '写入端正文：跨端读取单测。',
    why: '因为要验证另一个进程写下的项目经验能被本端送达',
    howToApply: '在跨端读取单测时按这条核对'
  });
  assert.equal(saved.ok, true, `写入失败：${JSON.stringify(saved)}`);

  // 写入端自己的索引里有，读端自己的索引里没有：送达索引落在各自的插件数据目录。
  assert.ok(deliveredText({ dataDir: ctx.writerDataDir, workspaceRoot: ctx.workspace }).titles.includes(title), '写入端索引里没有该条');
  const indexPath = hostIndexPath(ctx.readerDataDir, ctx.workspace);
  assert.equal(existsSync(indexPath), false, '读端不应凭空出现索引文件');
  assert.equal(readMemoryIndexForHook(workspaceHash(ctx.workspace, { requireExists: false }), { dataDir: ctx.readerDataDir }), null);

  clearHostIndex({ dataDir: ctx.readerDataDir, workspaceRoot: ctx.workspace });
  const firstPass = deliveredText({ dataDir: ctx.readerDataDir, workspaceRoot: ctx.workspace });
  assert.equal(firstPass.text, '', '读端未重建索引时不应算出送达文本');

  const result = crossHostRead({
    readerDataDir: ctx.readerDataDir,
    workspaceRoot: ctx.workspace,
    tiangongHome: ctx.tiangongHome,
    title
  });
  assert.equal(result.hadIndexBefore, false);
  assert.equal(result.containsTitle, true, `重建后送达文本里没有该条：${result.text}`);
  assert.ok(result.afterTitles.includes(title), `重建后索引里没有该条：${JSON.stringify(result.afterTitles)}`);
});

test('跨端读取：反向（另一端写入）同样成立', (t) => {
  const ctx = fixture(t, 'reverse');
  const titleA = '单测跨端记忆-甲';
  const titleB = '单测跨端记忆-乙';
  assert.equal(writeProjectMemory({
    dataDir: ctx.writerDataDir,
    tiangongHome: ctx.tiangongHome,
    workspaceRoot: ctx.workspace,
    title: titleA,
    body: '甲正文',
    why: '因为要验证双向跨端读取',
    howToApply: '在反向单测时按这条核对'
  }).ok, true);
  assert.equal(writeProjectMemory({
    dataDir: ctx.readerDataDir,
    tiangongHome: ctx.tiangongHome,
    workspaceRoot: ctx.workspace,
    title: titleB,
    body: '乙正文',
    why: '因为要验证双向跨端读取',
    howToApply: '在反向单测时按这条核对'
  }).ok, true);

  const result = crossHostRead({
    readerDataDir: ctx.writerDataDir,
    workspaceRoot: ctx.workspace,
    tiangongHome: ctx.tiangongHome,
    title: titleB
  });
  assert.equal(result.containsTitle, true, `反向送达文本里没有乙：${result.text}`);
  assert.ok(result.afterTitles.includes(titleA), '写入端自己的条目不应丢');
  assert.ok(result.afterTitles.includes(titleB), '另一端的条目应出现在重建后的索引里');
});

test('宿主标识过滤：标注了其他宿主的记忆不送给 DSH', (t) => {
  const ctx = fixture(t, 'hosts');
  const shared = '单测宿主过滤-共享';
  const agOnly = '单测宿主过滤-仅AG';
  for (const [title, hosts] of [[shared, []], [agOnly, ['antigravity']]]) {
    const saved = writeProjectMemory({
      dataDir: ctx.writerDataDir,
      tiangongHome: ctx.tiangongHome,
      workspaceRoot: ctx.workspace,
      title,
      body: `${title} 正文`,
      why: '因为要验证宿主字段的送达过滤',
      howToApply: '在宿主过滤单测时按这条核对',
      hosts
    });
    assert.equal(saved.ok, true, `写入 ${title} 失败：${JSON.stringify(saved)}`);
  }
  rebuildHostIndex({ dataDir: ctx.writerDataDir, workspaceRoot: ctx.workspace, tiangongHome: ctx.tiangongHome });
  const forDsh = deliveredText({ dataDir: ctx.writerDataDir, workspaceRoot: ctx.workspace, host: 'dsh' });
  const forAg = deliveredText({ dataDir: ctx.writerDataDir, workspaceRoot: ctx.workspace, host: 'antigravity' });
  assert.ok(forDsh.titles.includes(shared), '未标注宿主的记忆应对所有宿主送达');
  assert.equal(forDsh.titles.includes(agOnly), false, '只标注 antigravity 的记忆不应送给 DSH');
  assert.ok(forAg.titles.includes(agOnly), '只标注 antigravity 的记忆应送给 AG');
});

test('记忆原件落在共享天工目录，两端写入后同一目录可见', (t) => {
  const ctx = fixture(t, 'home');
  const titles = ['单测原件-一端', '单测原件-另一端'];
  for (const [index, title] of titles.entries()) {
    const saved = writeProjectMemory({
      dataDir: index === 0 ? ctx.writerDataDir : ctx.readerDataDir,
      tiangongHome: ctx.tiangongHome,
      workspaceRoot: ctx.workspace,
      title,
      body: `${title} 正文`,
      why: '因为要验证原件落在共享库',
      howToApply: '在原件落点单测时按这条核对'
    });
    assert.equal(saved.ok, true);
    assert.ok(String(saved.filePath || '').startsWith(ctx.tiangongHome), `原件未落在共享天工目录：${saved.filePath}`);
  }
  const memoryRoot = join(ctx.tiangongHome, 'memory');
  assert.ok(existsSync(memoryRoot), '共享天工目录下没有 memory 目录');
});

test('残片扫描不会把本机临时目录误判为个人路径残留', () => {
  const tempPath = join(tmpdir(), 'tg-igroup-sample', 'workspace');
  assert.equal(findResidualFragments(tempPath).length, 0, `临时目录被误判：${describeResiduals(tempPath)}`);
  assert.ok(RESIDUAL_TARGETS.some((item) => item.name === 'userPath'));
});
