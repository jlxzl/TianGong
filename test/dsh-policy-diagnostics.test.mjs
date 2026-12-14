/**
 * DSH 项目策略与脱敏诊断门禁（B10 / G04）。
 *
 * 覆盖：
 * 1. 策略快照：四层结构齐全、仓库层仅可收紧项标注、缺失仓库配置时仍有全局与默认；
 * 2. 项目自检清单：存在、policy.json 路径覆盖、缺失三种路径；
 * 3. 诊断包：宿主/子系统/日志尾部/文件清单齐全，合成密钥、Bearer 与个人绝对路径逐项脱敏，
 *    `assertNoSecrets` 对注入的假密钥必须报错；
 * 4. 控制台三个操作经 `getConsoleOp` 调用返回结构正确，卸载后全部注销；
 * 5. 客户端组件用与构建脚本相同的 esbuild 参数重建，产物含 PolicyPanel、无危险 DOM/emoji、只 require react。
 *
 * 全部使用临时 dataDir、临时工作区与合成内容，不联网、不读写真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import { findCredentials, PLACEHOLDER_USERNAMES } from '../src/core/privacy-redact.mjs';
import { savePrivatePolicyOverlay } from '../src/core/project-policy.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { readChecklist, readPolicySnapshot } from '../src/hosts/dsh/policy-console.mjs';
import { assertNoSecrets, createDiagnosticBundle, serializeDiagnosticBundle } from '../src/hosts/dsh/diagnostics.mjs';
import { getConsoleOp, registerPolicyConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');
const DANGEROUS_DOM = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const EMOJI = /\p{Extended_Pictographic}/u;

// 合成凭据：分段拼接，避免仓库卫生扫描把测试源码当成明文密钥。
const SYNTHETIC_TOKEN = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const SYNTHETIC_BEARER = ['abcdefghij', 'klmnopqrst', 'uvwxyz0123', '456789'].join('');

function todayStamp(now = Date.now()) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function createFixture(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-policy-${tag}-`));
  const dataDir = join(root, 'data');
  const tiangongHome = join(root, 'tg-home');
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, '.tiangong'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const runtime = createRuntime({ dataDir, tiangongHome, workspace }, { version: '0.26.0' });
  runtime.status = {
    markReady() {},
    markFailed() {},
    snapshot: () => ({
      ready: ['console', 'policy-console', 'tools'],
      failed: [{ id: 'synthetic', message: '合成装配失败' }]
    })
  };
  return {
    root,
    dataDir,
    tiangongHome,
    workspace,
    runtime,
    dispose() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function writeRepoPolicy(workspace, doc) {
  mkdirSync(join(workspace, '.tiangong'), { recursive: true });
  writeFileSync(
    join(workspace, '.tiangong', 'policy.json'),
    `${JSON.stringify({ version: 1, ...doc }, null, 2)}\n`,
    'utf8'
  );
}

test('策略快照：四层结构齐全、仓库仅可收紧项标注正确、本机层最后覆盖', () => {
  const fixture = createFixture('layers');
  try {
    writeRepoPolicy(fixture.workspace, {
      profile: 'light_mode',
      stackTags: ['node', 'esbuild'],
      overrides: {
        'dailyReview.minSubstantiveFiles': 7,
        'dailyReview.minChangedLines': 10,
        'dailyReview.commitGateEnabled': false
      }
    });
    savePrivatePolicyOverlay(fixture.workspace, {
      overrides: { 'dailyReview.enabled': true }
    }, { dataDir: fixture.dataDir });

    const snapshot = readPolicySnapshot(fixture.runtime, { workspaceRoot: fixture.workspace });
    assert.equal(snapshot.supported, true);
    assert.equal(snapshot.profile, 'light_mode');
    assert.equal(snapshot.profileSource, 'repo');
    assert.equal(snapshot.agentPreset, 'unknown');
    assert.equal(snapshot.workspaceHash, workspaceHash(fixture.workspace));
    assert.deepEqual(snapshot.sources.map((source) => source.layer), ['global', 'profile', 'repo', 'private']);

    for (const source of snapshot.sources) {
      assert.equal(typeof source.path, 'string', `${source.layer} 层必须有展示路径`);
      assert.equal(typeof source.configured, 'boolean');
      assert.equal(typeof source.values, 'object');
      assert.ok(Array.isArray(source.overridden));
    }

    const repoLayer = snapshot.sources.find((source) => source.layer === 'repo');
    assert.equal(repoLayer.configured, true);
    assert.equal(repoLayer.path, '.tiangong/policy.json', '仓库层路径必须是工作区相对路径');
    assert.deepEqual(repoLayer.tightenOnlyKeys, ['dailyReview.minChangedLines', 'dailyReview.minSubstantiveFiles']);

    const privateLayer = snapshot.sources.find((source) => source.layer === 'private');
    assert.equal(privateLayer.configured, true);
    assert.ok(privateLayer.path.startsWith('projects/'), '本机层路径必须相对插件数据目录');
    assert.ok(!privateLayer.path.includes(fixture.root), '本机层路径不得出现完整数据目录');

    const byKey = new Map(snapshot.entries.map((entry) => [entry.key, entry]));
    assert.equal(byKey.get('dailyReview.minSubstantiveFiles').value, 7);
    assert.equal(byKey.get('dailyReview.minSubstantiveFiles').source, 'repo');
    assert.equal(byKey.get('dailyReview.minSubstantiveFiles').tightenOnly, true);
    assert.equal(byKey.get('dailyReview.minChangedLines').value, 60, '仓库把阈值放宽到 10 必须被拒绝');
    assert.equal(byKey.get('dailyReview.minChangedLines').source, 'global');
    assert.equal(byKey.get('dailyReview.minChangedLines').tightenOnly, true);
    assert.ok(repoLayer.overridden.includes('dailyReview.minChangedLines'));
    assert.equal(byKey.get('dailyReview.commitGateEnabled').value, false);
    assert.equal(byKey.get('dailyReview.commitGateEnabled').source, 'repo');

    assert.equal(privateLayer.values['dailyReview.enabled'], true);
    assert.equal(byKey.get('dailyReview.enabled').value, true);
    assert.equal(byKey.get('dailyReview.enabled').source, 'private', '本机层最后应用');
    assert.ok(snapshot.sources.find((source) => source.layer === 'profile').overridden.includes('dailyReview.enabled'));

    assert.deepEqual(snapshot.stackTags, ['node', 'esbuild']);
    assert.ok(snapshot.relaxedKeys.includes('dailyReview.minChangedLines'));
    assert.ok(snapshot.tightenOnlyKeys.includes('dailyReview.minSubstantiveFiles'));
    assert.ok(snapshot.notes.join('\n').includes('只允许'));
    assert.ok(snapshot.notes.join('\n').includes('仓库层'));
  } finally {
    fixture.dispose();
  }
});

test('策略快照：缺失仓库配置时仍保留全局与画像层，默认值来自共享设置', () => {
  const fixture = createFixture('defaults');
  try {
    rmSync(join(fixture.workspace, '.tiangong'), { recursive: true, force: true });

    const snapshot = readPolicySnapshot(fixture.runtime, {});
    assert.equal(snapshot.supported, true);
    assert.equal(snapshot.workspaceRoot, fixture.workspace, '缺省工作区取宿主运行时登记的值');
    assert.equal(snapshot.profile, 'heavy_engineering');
    assert.deepEqual(snapshot.sources.map((source) => source.layer), ['global', 'profile', 'repo', 'private']);

    const repoLayer = snapshot.sources.find((source) => source.layer === 'repo');
    assert.equal(repoLayer.configured, false);
    assert.deepEqual(repoLayer.values, {});
    assert.deepEqual(repoLayer.overridden, []);
    assert.equal(snapshot.sources.find((source) => source.layer === 'private').configured, false);
    assert.equal(snapshot.hasRepoConfig, false);
    assert.equal(snapshot.hasPrivateOverlay, false);

    const byKey = new Map(snapshot.entries.map((entry) => [entry.key, entry]));
    assert.equal(byKey.get('dailyReview.enabled').value, true);
    assert.equal(byKey.get('dailyReview.enabled').defaultValue, true);
    assert.equal(byKey.get('modules.projectPolicy.defaultProfile').value, 'heavy_engineering');
    assert.equal(byKey.get('modules.projectPolicy.defaultProfile').defaultValue, 'heavy_engineering');
    assert.ok(snapshot.notes.join('\n').includes('没有 .tiangong/policy.json'));
  } finally {
    fixture.dispose();
  }
});

test('自检清单：存在时按标题分组并识别任务勾选，policy.json 可覆盖路径，缺失时给出原因', () => {
  const fixture = createFixture('checklist');
  try {
    writeFileSync(join(fixture.workspace, '.tiangong', 'review-checklist.md'), [
      '# 发布前自检',
      '## 构建',
      '- [x] node scripts/build-dsh.mjs',
      '- [ ] node scripts/test.mjs',
      '## 安全',
      '1. 不提交密钥',
      ''
    ].join('\n'), 'utf8');

    const found = readChecklist(fixture.runtime, {});
    assert.equal(found.supported, true);
    assert.equal(found.exists, true);
    assert.equal(found.rel, '.tiangong/review-checklist.md');
    assert.equal(found.source, 'tiangong');
    assert.equal(found.itemCount, 3);
    assert.deepEqual(found.sections.map((section) => section.title), ['构建', '安全']);
    assert.equal(found.sections[0].items[0].checked, true);
    assert.equal(found.sections[0].items[1].checked, false);
    assert.equal(found.sections[1].items[0].checked, null);
    assert.equal(found.truncated, false);

    writeRepoPolicy(fixture.workspace, { profile: 'heavy_engineering', reviewChecklist: 'docs/checklist.md' });
    mkdirSync(join(fixture.workspace, 'docs'), { recursive: true });
    writeFileSync(join(fixture.workspace, 'docs', 'checklist.md'), '# 覆盖清单\n- [ ] 逐条核对\n', 'utf8');

    const overridden = readChecklist(fixture.runtime, {});
    assert.equal(overridden.exists, true);
    assert.equal(overridden.rel, 'docs/checklist.md', 'policy.json 的 reviewChecklist 优先于默认路径');
    assert.equal(overridden.source, 'policy');
    assert.equal(overridden.itemCount, 1);

    const emptyWorkspace = join(fixture.root, 'empty-workspace');
    mkdirSync(emptyWorkspace, { recursive: true });
    const missing = readChecklist(fixture.runtime, { workspaceRoot: emptyWorkspace });
    assert.equal(missing.supported, true);
    assert.equal(missing.exists, false);
    assert.equal(missing.rel, '.tiangong/review-checklist.md');
    assert.equal(missing.itemCount, 0);
    assert.ok(missing.reason, '清单缺失必须说明原因');
  } finally {
    fixture.dispose();
  }
});

test('诊断包：含宿主/子系统/日志尾部，合成密钥、Bearer 与个人路径全部脱敏', () => {
  const fixture = createFixture('diag');
  try {
    fixture.runtime.updateSettings({ modules: { projectPolicy: { defaultProfile: 'light_mode' } } });
    const logFile = join(fixture.dataDir, 'logs', `dsh-host-${todayStamp()}.jsonl`);
    mkdirSync(join(fixture.dataDir, 'logs'), { recursive: true });

    const realUser = (process.env.USERNAME || process.env.USER || '').trim();
    const realUserUsable = Boolean(realUser) && !PLACEHOLDER_USERNAMES.has(realUser.toLowerCase());
    const personalPath = realUserUsable
      ? (process.platform === 'win32'
        ? `C:\\Users\\${realUser}\\projects\\demo\\secret.txt`
        : `/home/${realUser}/projects/demo/secret.txt`)
      : fixture.workspace;
    appendFileSync(logFile, `${JSON.stringify({
      t: Date.now(),
      kind: 'test/synthetic',
      data: {
        note: `Bearer ${SYNTHETIC_BEARER}`,
        token: SYNTHETIC_TOKEN,
        cwd: fixture.workspace,
        dir: personalPath
      }
    })}\n`, 'utf8');
    writeFileSync(join(fixture.dataDir, 'diagnostics-note.txt'), 'x'.repeat(32), 'utf8');

    const bundle = createDiagnosticBundle(fixture.runtime, { workspaceRoot: fixture.workspace, includeLogTail: 20 });
    assert.equal(bundle.kind, 'tiangong-dsh-diagnostics');
    assert.equal(bundle.host.hostId, 'dsh');
    assert.equal(bundle.host.pluginVersion, '0.26.0');
    assert.deepEqual(bundle.subsystems.ready, ['console', 'policy-console', 'tools']);
    assert.equal(bundle.subsystems.failed.length, 1);
    assert.equal(bundle.policy.supported, true);
    assert.equal(bundle.policy.profile, 'light_mode');
    assert.equal(bundle.logs.included, true);
    assert.ok(bundle.logs.lines.length >= 1, '诊断包必须包含日志尾部');
    assert.equal(bundle.files.exists, true);
    assert.ok(bundle.files.entries.some((entry) => entry.path === 'diagnostics-note.txt'));
    assert.ok(bundle.files.entries.some((entry) => entry.path === 'settings.json'));
    assert.ok(bundle.files.totalBytes >= 32);
    assert.equal(bundle.selfCheck.ok, true);

    const serialized = JSON.stringify(bundle);
    assert.ok(!serialized.includes(SYNTHETIC_TOKEN), '不得包含合成密钥');
    assert.ok(!serialized.includes(SYNTHETIC_BEARER), '不得包含 Bearer 原文');
    assert.ok(!serialized.includes(personalPath), '不得包含个人绝对路径');
    assert.ok(!serialized.includes(fixture.root), '不得包含完整临时目录');
    assert.ok(!serialized.includes(fixture.workspace), '不得包含完整工作区路径');
    assert.ok(!serialized.includes(fixture.dataDir), '不得包含完整插件数据目录');
    assert.deepEqual(findCredentials(serialized), [], '序列化文本必须通过共享凭据规则');
    assert.doesNotThrow(() => assertNoSecrets(bundle));

    const text = serializeDiagnosticBundle(bundle, { format: 'text' });
    assert.match(text, /天工 DSH 诊断包/);
    assert.ok(!text.includes(SYNTHETIC_TOKEN));
    assert.ok(!text.includes(SYNTHETIC_BEARER));
    assert.deepEqual(findCredentials(text), []);

    const withoutTail = createDiagnosticBundle(fixture.runtime, { workspaceRoot: fixture.workspace, includeLogTail: false });
    assert.equal(withoutTail.logs.included, false);
    assert.deepEqual(withoutTail.logs.lines, []);

    // 自查必须真的能拦住注入的假密钥，而不是永远 ok。
    assert.throws(
      () => assertNoSecrets({ leak: SYNTHETIC_TOKEN }),
      (error) => {
        assert.equal(error.code, 'DIAGNOSTICS_NOT_CLEAN');
        assert.match(error.message, /凭据/);
        return true;
      }
    );
    assert.throws(
      () => assertNoSecrets({ leak: `Authorization: Bearer ${SYNTHETIC_BEARER}` }),
      (error) => error.code === 'DIAGNOSTICS_NOT_CLEAN'
    );
    if (realUserUsable) {
      assert.throws(
        () => assertNoSecrets({ leak: personalPath }),
        (error) => error.code === 'DIAGNOSTICS_NOT_CLEAN' && error.personalPaths.length > 0
      );
    }
  } finally {
    fixture.dispose();
  }
});

test('控制台：policy.snapshot / policy.checklist / diagnostics.bundle 可调用且卸载后注销', async () => {
  const fixture = createFixture('ops');
  writeRepoPolicy(fixture.workspace, { profile: 'light_mode', overrides: { 'dailyReview.commitGateEnabled': false } });
  const dispose = registerPolicyConsoleOps(fixture.runtime);
  try {
    const snapshotOp = getConsoleOp('policy.snapshot');
    const checklistOp = getConsoleOp('policy.checklist');
    const diagnosticsOp = getConsoleOp('diagnostics.bundle');
    assert.ok(snapshotOp && typeof snapshotOp.handler === 'function');
    assert.ok(checklistOp && typeof checklistOp.handler === 'function');
    assert.ok(diagnosticsOp && typeof diagnosticsOp.handler === 'function');

    const snapshot = await snapshotOp.handler(fixture.runtime, {});
    assert.equal(snapshot.supported, true);
    assert.equal(snapshot.sources.length, 4);
    assert.equal(snapshot.profile, 'light_mode');

    const checklist = await checklistOp.handler(fixture.runtime, {});
    assert.equal(typeof checklist.exists, 'boolean');
    assert.ok(Array.isArray(checklist.sections));

    const json = await diagnosticsOp.handler(fixture.runtime, { format: 'json' });
    assert.equal(json.supported, true);
    assert.equal(json.format, 'json');
    assert.equal(json.bundle.selfCheck.ok, true);
    assert.ok(json.bytes > 0);
    const parsed = JSON.parse(json.content);
    assert.equal(parsed.kind, 'tiangong-dsh-diagnostics');
    assert.equal(parsed.host.hostId, 'dsh');

    const text = await diagnosticsOp.handler(fixture.runtime, { format: 'text', includeLogTail: false });
    assert.equal(text.format, 'text');
    assert.match(text.content, /天工 DSH 诊断包/);
    assert.equal(text.bundle.logs.included, false);

    await assert.rejects(
      async () => diagnosticsOp.handler(fixture.runtime, { format: 'yaml' }),
      (error) => error.code === 'INVALID_ARGUMENT'
    );
  } finally {
    dispose();
  }
  assert.equal(getConsoleOp('policy.snapshot'), undefined);
  assert.equal(getConsoleOp('policy.checklist'), undefined);
  assert.equal(getConsoleOp('diagnostics.bundle'), undefined);
});

/** 最小 React 替身：只提供宿主会注入的成员，不渲染组件。 */
function fakeReact() {
  return {
    default: { createElement() { return null; } },
    createElement() { return null; },
    useState() { return [{}, () => {}]; },
    useEffect() {},
    useCallback(fn) { return fn; }
  };
}

test('客户端组件：esbuild 产物含 PolicyPanel、无危险 DOM/emoji、只 require react', async () => {
  const result = await esbuild.build({
    entryPoints: [join(clientDir, 'policy-panel.js')],
    bundle: true,
    platform: 'neutral',
    format: 'cjs',
    target: 'es2022',
    packages: 'bundle',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    write: false,
    minify: true,
    charset: 'utf8',
    logLevel: 'silent'
  });
  assert.equal(result.errors.length, 0, `组件构建失败：${result.errors.map((error) => error.text).join('; ')}`);
  const body = result.outputFiles[0].text;
  assert.ok(!/\uFEFF/.test(body), '产物不应包含 UTF-8 BOM');
  assert.ok(!EMOJI.test(body), '产物不应包含 emoji');
  assert.ok(!DANGEROUS_DOM.test(body), '产物不应包含 innerHTML/outerHTML/insertAdjacentHTML');
  assert.match(body, /PolicyPanel\s*:\s*\(\)\s*=>/, '产物导出表必须含 PolicyPanel');

  const specifiers = [...new Set([...body.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((match) => match[1]))];
  assert.deepEqual(specifiers, ['react'], '产物只应 require 宿主提供的 react');

  const factory = new Function(
    'require',
    `var module = { exports: {} };\nvar exports = module.exports;\n${body}\n;return module.exports;`
  );
  const exported = factory((specifier) => {
    assert.equal(specifier, 'react');
    return fakeReact();
  });
  assert.equal(typeof exported.PolicyPanel, 'function');

  const source = readFileSync(join(clientDir, 'policy-panel.js'), 'utf8');
  assert.ok(!/\uFEFF/.test(source), '源码不应包含 UTF-8 BOM');
  assert.ok(!EMOJI.test(source), '源码不应包含 emoji');
  assert.ok(!DANGEROUS_DOM.test(source), '源码不应包含危险 DOM API');
  assert.ok(!/\bfetch\s*\(/.test(source), '组件不应直接调用 fetch，应复用 api.js');
  assert.ok(/from '\.\/api\.js'/.test(source), '组件必须从 ./api.js 引入共享封装');
  for (const fragment of source.match(/var\(--[a-z0-9-]+\)/g) || []) {
    assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `组件引用了非主题变量 ${fragment}`);
  }
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(source), '组件不应写死十六进制颜色');
  assert.ok(!/\brgba?\(/.test(source), '组件不应写死 rgb/rgba 颜色');
});
