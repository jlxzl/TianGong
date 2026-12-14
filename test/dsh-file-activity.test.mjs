/**
 * 天工 DSH 文件与命令活动门禁（验收表 C05 的只读部分）
 *
 * 覆盖：
 * 1. 从合成的 `tool/call` + `tool/result` 事件里抽取编辑与命令活动，按 callId 配对成败、错误与耗时；
 * 2. 三种排序（time / path / status）与三种分组（none / path / tool）；
 * 3. 截断口径：命令 400 字符、错误 300 字符、单路径 200 条、全局 limit，并回 `truncated` 与原因；
 * 4. 越界路径标 `outsideWorkspace` 而不是隐藏；只读，不读文件内容；
 * 5. 控制台 `files.activity` 经 `getConsoleOp` 调用（参数校验、上下文缺失降级、卸载）；
 * 6. 客户端 esbuild 构建含 `FilesPanel`、只用宿主 React、无危险 DOM 与 emoji、只用 `--dsw-alias-*` 主题变量。
 *
 * 全部用合成事件与临时目录，不启动宿主、不读写真实会话与真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import { collectFileActivity, FILE_ACTIVITY_LIMITS } from '../src/hosts/dsh/file-activity.mjs';
import { getConsoleOp, registerFileConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');
const hostDir = join(rootDir, 'src', 'hosts', 'dsh');

const IS_WIN = process.platform === 'win32';
const WORKSPACE = IS_WIN ? 'C:\\work\\demo' : '/work/demo';
const OUTSIDE = IS_WIN ? 'D:\\other\\outside.txt' : '/other/outside.txt';
const DANGEROUS_DOM = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const EMOJI = /\p{Extended_Pictographic}/u;

function evt(type, seq, time, data = {}) {
  return { type, seq, time, data };
}

function textBlock(text) {
  return [{ type: 'text', text }];
}

/** 会话查询替身：readSession 返回固定快照，编号不符时抛错。 */
function makeQuery(header, events) {
  return {
    async readSession(id) {
      if (String(header.id) !== String(id)) throw new Error(`missing session ${id}`);
      return { session: { id: header.id, header }, events };
    }
  };
}

function ctxOf(query) {
  return { get: (name) => (name === 'sessionQuery' ? query : undefined) };
}

function findActivity(result, predicate) {
  return result.activities.find(predicate);
}

function assertCleanText(name, text) {
  assert.ok(!/\uFEFF/.test(text), `${name} 不应包含 UTF-8 BOM`);
  assert.ok(!EMOJI.test(text), `${name} 不应包含 emoji`);
}

/** 与 scripts/build-dsh.mjs 一致的客户端构建参数（只把 write 换成 false）。 */
const CLIENT_BUILD_OPTIONS = {
  bundle: true,
  platform: 'neutral',
  format: 'cjs',
  target: 'es2022',
  packages: 'bundle',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: { __TIANGONG_VERSION__: JSON.stringify('0.0.0-test') },
  write: false,
  charset: 'utf8',
  logLevel: 'silent'
};

async function buildClient(minify) {
  const result = await esbuild.build({
    ...CLIENT_BUILD_OPTIONS,
    entryPoints: [join(clientDir, 'index.js')],
    minify
  });
  assert.equal(result.errors.length, 0, `客户端构建失败：${result.errors.map((error) => error.text).join('; ')}`);
  return result.outputFiles[0].text;
}

/** 按宿主模块表约定物化产物：只给 `require`，导出经 `module.exports` 交付。 */
function materialize(body, requireShim) {
  const factory = new Function(
    'require',
    `var module = { exports: {} };\nvar exports = module.exports;\n${body}\n;return module.exports;`
  );
  return factory(requireShim);
}

function fakeReact() {
  return {
    default: { createElement() { return null; } },
    createElement() { return null; },
    useState() { return [null, () => {}]; },
    useEffect() {},
    useCallback(fn) { return fn; }
  };
}

/* ------------------------------ 抽取与配对 ------------------------------ */

function basicEvents() {
  const appPath = join(WORKSPACE, 'src', 'app.js');
  const utilPath = join(WORKSPACE, 'src', 'util.js');
  return [
    evt('turn/start', 0, 900, { turn: 1 }),
    evt('tool/call', 1, 1000, {
      name: 'write',
      callId: 'c-write',
      arguments: JSON.stringify({ file_path: appPath, content: 'hello world' })
    }),
    evt('tool/result', 2, 1025, { callId: 'c-write', message: { content: textBlock('已写入') } }),
    evt('tool/call', 3, 1100, {
      name: 'edit',
      callId: 'c-edit',
      arguments: { file_path: utilPath, old_string: 'a', new_string: 'be' }
    }),
    evt('tool/result', 4, 1140, {
      callId: 'c-edit',
      error: { code: 'E_EDIT' },
      message: { content: textBlock('编辑失败：文件被占用') }
    }),
    evt('tool/call', 5, 1200, { name: 'pwsh', callId: 'c-pwsh', arguments: { command: 'npm test' } }),
    evt('tool/result', 6, 1700, {
      callId: 'c-pwsh',
      message: { content: textBlock('AssertionError: 期望 1 实际 2\n[exit code: 1]') }
    }),
    evt('tool/call', 7, 1800, { name: 'bash', callId: 'c-bash', arguments: { command: 'git status' } }),
    evt('tool/result', 8, 1812, { callId: 'c-bash', message: { content: textBlock('clean\n[exit code: 0]') } }),
    evt('tool/call', 9, 1900, { name: 'read', callId: 'c-read', arguments: { file_path: appPath } }),
    evt('tool/result', 10, 1910, { callId: 'c-read', message: { content: textBlock('文件内容不应被读取') } }),
    evt('tool/call', 11, 2000, {
      name: 'apply_patch',
      callId: 'c-patch',
      arguments: { input: '*** Begin Patch\n*** Update File: src/patch-target.js\n@@\n-a\n+b\n*** End Patch' }
    }),
    evt('tool/result', 12, 2010, { callId: 'c-patch', message: { content: textBlock('Done') } })
  ];
}

test('文件与命令抽取：按 callId 配对成败、错误、退出码、耗时与写入载荷', async () => {
  const result = await collectFileActivity(ctxOf(makeQuery({ id: 's1', cwd: WORKSPACE }, basicEvents())), {
    sessionId: 's1'
  });
  assert.equal(result.supported, true);
  assert.equal(result.found, true);
  assert.equal(result.workspaceRoot, normalize(WORKSPACE));
  assert.equal(result.order, 'time');
  assert.equal(result.groupBy, 'none');
  assert.equal(result.counts.edits, 3, 'write + edit + apply_patch 共三条编辑');
  assert.equal(result.counts.commands, 2);
  assert.equal(result.counts.errors, 2, 'edit 与 pwsh 各一条失败');
  assert.equal(result.total, 5);
  assert.equal(result.truncated, false);

  const write = findActivity(result, (item) => item.callId === 'c-write');
  assert.equal(write.kind, 'edit');
  assert.equal(write.tool, 'write');
  assert.ok(write.path.endsWith('src/app.js'));
  assert.equal(write.status, 'ok');
  assert.equal(write.outsideWorkspace, false);
  assert.equal(write.bytes, Buffer.byteLength('hello world', 'utf8'));
  assert.equal(write.durationMs, 25);

  const edit = findActivity(result, (item) => item.callId === 'c-edit');
  assert.equal(edit.status, 'error');
  assert.equal(edit.errorText, '编辑失败：文件被占用');
  assert.equal(edit.bytes, Buffer.byteLength('be', 'utf8'));

  const pwsh = findActivity(result, (item) => item.callId === 'c-pwsh');
  assert.equal(pwsh.kind, 'command');
  assert.equal(pwsh.command, 'npm test');
  assert.equal(pwsh.status, 'error');
  assert.equal(pwsh.exitCode, 1);
  assert.match(pwsh.errorText, /AssertionError/);
  assert.ok(!pwsh.errorText.includes('[exit code'), '错误文本里不重复退出码标记');
  assert.equal(pwsh.durationMs, 500);

  const bash = findActivity(result, (item) => item.callId === 'c-bash');
  assert.equal(bash.status, 'ok');
  assert.equal(bash.exitCode, 0);
  assert.equal(bash.errorText, undefined);

  const patch = findActivity(result, (item) => item.callId === 'c-patch');
  assert.equal(patch.kind, 'edit');
  assert.ok(patch.path.endsWith('src/patch-target.js'), 'apply_patch 的补丁头应抽取为被改文件');
  assert.equal(patch.status, 'ok');

  assert.ok(!result.activities.some((item) => item.tool === 'read'), '读取类工具不计入文件活动');
});

test('排序：time / path / status，未知取值回落到 time', async () => {
  const paths = [
    join(WORKSPACE, 'z.js'),
    join(WORKSPACE, 'a.js'),
    join(WORKSPACE, 'm.js')
  ];
  const events = [];
  let seq = 0;
  const times = [3000, 2000, 1000];
  paths.forEach((path, index) => {
    const callId = `c-${index}`;
    events.push(evt('tool/call', seq += 1, times[index], {
      name: 'write',
      callId,
      arguments: { file_path: path, content: 'x' }
    }));
    events.push(evt('tool/result', seq += 1, times[index] + 1, {
      callId,
      ...(index === 0 ? { error: { code: 'E_WRITE' } } : {}),
      message: { content: textBlock('ok') }
    }));
  });
  const query = makeQuery({ id: 's2', cwd: WORKSPACE }, events);

  const byTime = await collectFileActivity(ctxOf(query), { sessionId: 's2', order: 'time' });
  assert.deepEqual(byTime.activities.map((item) => item.at), [1000, 2000, 3000]);

  const byPath = await collectFileActivity(ctxOf(query), { sessionId: 's2', order: 'path' });
  const displayPaths = paths.map((path) => path.replace(/\\/g, '/'));
  assert.deepEqual(byPath.activities.map((item) => item.path), [displayPaths[1], displayPaths[2], displayPaths[0]]);

  const byStatus = await collectFileActivity(ctxOf(query), { sessionId: 's2', order: 'status' });
  assert.equal(byStatus.activities[0].status, 'error');
  assert.deepEqual(byStatus.activities.slice(1).map((item) => item.at), [1000, 2000]);

  const fallback = await collectFileActivity(ctxOf(query), { sessionId: 's2', order: '不存在的排序' });
  assert.equal(fallback.order, 'time');
  assert.deepEqual(fallback.activities.map((item) => item.at), [1000, 2000, 3000]);
});

test('分组：按路径与按工具，命令归入单独一组', async () => {
  const query = makeQuery({ id: 's1', cwd: WORKSPACE }, basicEvents());
  const byPath = await collectFileActivity(ctxOf(query), { sessionId: 's1', groupBy: 'path' });
  assert.equal(byPath.groupBy, 'path');
  const pathKeys = byPath.groups.map((group) => group.key);
  assert.ok(pathKeys.includes('（命令）'), '命令应归入「（命令）」组');
  assert.equal(byPath.groups.reduce((sum, group) => sum + group.count, 0), byPath.activities.length);
  const commandGroup = byPath.groups.find((group) => group.key === '（命令）');
  assert.equal(commandGroup.commands, 2);
  assert.equal(commandGroup.errors, 1);

  const byTool = await collectFileActivity(ctxOf(query), { sessionId: 's1', groupBy: 'tool' });
  assert.equal(byTool.groupBy, 'tool');
  const toolKeys = byTool.groups.map((group) => group.key).sort();
  assert.deepEqual(toolKeys, ['apply_patch', 'bash', 'edit', 'pwsh', 'write']);
  assert.equal(byTool.groups.reduce((sum, group) => sum + group.count, 0), byTool.activities.length);

  const none = await collectFileActivity(ctxOf(query), { sessionId: 's1', groupBy: 'none' });
  assert.deepEqual(none.groups, []);
  const fallback = await collectFileActivity(ctxOf(query), { sessionId: 's1', groupBy: '不存在的分组' });
  assert.equal(fallback.groupBy, 'none');
});

/* ------------------------------ 截断与越界 ------------------------------ */

test('截断：命令 400 字符、错误 300 字符、单路径 200 条', async () => {
  const longCommand = 'x'.repeat(FILE_ACTIVITY_LIMITS.commandChars + 100);
  const longError = 'e'.repeat(FILE_ACTIVITY_LIMITS.errorChars + 100);
  const events = [
    evt('tool/call', 1, 1000, { name: 'pwsh', callId: 'c-long', arguments: { command: longCommand } }),
    evt('tool/result', 2, 1100, {
      callId: 'c-long',
      error: { code: 'E_LONG' },
      message: { content: textBlock(longError) }
    })
  ];
  const longResult = await collectFileActivity(ctxOf(makeQuery({ id: 's3', cwd: WORKSPACE }, events)), {
    sessionId: 's3'
  });
  const item = longResult.activities[0];
  assert.equal(item.commandTruncated, true);
  assert.ok(Array.from(item.command).length <= FILE_ACTIVITY_LIMITS.commandChars + 1);
  assert.ok(item.command.endsWith('…'));
  assert.equal(item.errorTruncated, true);
  assert.ok(Array.from(item.errorText).length <= FILE_ACTIVITY_LIMITS.errorChars + 1);
  assert.equal(longResult.truncated, true);
  assert.ok(longResult.truncationReasons.some((reason) => reason.includes(`${FILE_ACTIVITY_LIMITS.commandChars}`)));
  assert.ok(longResult.truncationReasons.some((reason) => reason.includes(`${FILE_ACTIVITY_LIMITS.errorChars}`)));

  // 单路径上限：205 次写同一文件，只保留最近 200 条。
  const samePath = join(WORKSPACE, 'src', 'hot.js');
  const many = [];
  let seq = 0;
  for (let index = 0; index < FILE_ACTIVITY_LIMITS.perPath + 5; index += 1) {
    const callId = `c-${index}`;
    many.push(evt('tool/call', seq += 1, 1000 + index, {
      name: 'write',
      callId,
      arguments: { file_path: samePath, content: 'x' }
    }));
    many.push(evt('tool/result', seq += 1, 1001 + index, { callId, message: { content: textBlock('ok') } }));
  }
  const samePathResult = await collectFileActivity(ctxOf(makeQuery({ id: 's4', cwd: WORKSPACE }, many)), {
    sessionId: 's4',
    limit: FILE_ACTIVITY_LIMITS.maxLimit
  });
  assert.equal(samePathResult.total, FILE_ACTIVITY_LIMITS.perPath);
  assert.equal(samePathResult.activities.length, FILE_ACTIVITY_LIMITS.perPath);
  assert.equal(samePathResult.activities[0].at, 1005, '保留最近 200 条，最早 5 条被省略');
  assert.equal(samePathResult.truncated, true);
  assert.ok(samePathResult.truncationReasons.some((reason) => reason.includes('单路径')));

  // 全局上限：30 条按 limit 10 保留最近 10 条。
  const wide = [];
  for (let index = 0; index < 30; index += 1) {
    const callId = `w-${index}`;
    wide.push(evt('tool/call', seq += 1, 3000 + index, {
      name: 'write',
      callId,
      arguments: { file_path: join(WORKSPACE, `src/f${index}.js`), content: 'x' }
    }));
    wide.push(evt('tool/result', seq += 1, 3001 + index, { callId, message: { content: textBlock('ok') } }));
  }
  const limited = await collectFileActivity(ctxOf(makeQuery({ id: 's4', cwd: WORKSPACE }, wide)), {
    sessionId: 's4',
    limit: 10
  });
  assert.equal(limited.total, 30);
  assert.equal(limited.activities.length, 10);
  assert.equal(limited.activities[0].at, 3020);
  assert.equal(limited.truncated, true);
  assert.ok(limited.truncationReasons.some((reason) => reason.includes('上限 10')));
});

test('越界路径：标 outsideWorkspace 但不隐藏；工作区未知时不误报', async () => {
  const inside = join(WORKSPACE, 'src', 'inside.js');
  const events = [
    evt('tool/call', 1, 1000, { name: 'write', callId: 'c-in', arguments: { file_path: inside, content: 'x' } }),
    evt('tool/result', 2, 1010, { callId: 'c-in', message: { content: textBlock('ok') } }),
    evt('tool/call', 3, 1100, { name: 'write', callId: 'c-out', arguments: { file_path: OUTSIDE, content: 'y' } }),
    evt('tool/result', 4, 1110, { callId: 'c-out', message: { content: textBlock('ok') } }),
    evt('tool/call', 5, 1200, { name: 'write', callId: 'c-rel', arguments: { file_path: 'docs/readme.md', content: 'z' } }),
    evt('tool/result', 6, 1210, { callId: 'c-rel', message: { content: textBlock('ok') } })
  ];
  const result = await collectFileActivity(ctxOf(makeQuery({ id: 's5', cwd: WORKSPACE }, events)), {
    sessionId: 's5'
  });
  assert.equal(findActivity(result, (item) => item.callId === 'c-in').outsideWorkspace, false);
  const outsideItem = findActivity(result, (item) => item.callId === 'c-out');
  assert.ok(outsideItem, '越界路径必须保留在活动列表里');
  assert.equal(outsideItem.outsideWorkspace, true);
  assert.equal(
    findActivity(result, (item) => item.callId === 'c-rel').outsideWorkspace,
    false,
    '相对路径应按会话工作区解析'
  );

  // 会话没有工作区：无法判定越界，不能把全部路径标成越界。
  const noWorkspace = await collectFileActivity(ctxOf(makeQuery({ id: 's6' }, events)), { sessionId: 's6' });
  assert.equal(noWorkspace.workspaceRoot, '');
  assert.equal(findActivity(noWorkspace, (item) => item.callId === 'c-out').outsideWorkspace, false);
});

/* ------------------------------ 不支持与读不到 ------------------------------ */

test('不支持与读不到：明确区分宿主无服务、编号不存在与缺少参数', async () => {
  const noService = await collectFileActivity({ get: () => undefined }, { sessionId: 'x' });
  assert.equal(noService.supported, false);
  assert.match(noService.reason, /sessionQuery/);

  const missingId = await collectFileActivity({ get: () => undefined }, {});
  assert.equal(missingId.supported, false);
  assert.match(missingId.reason, /会话编号/);

  const brokenQuery = {
    async readSession() {
      throw new Error('corrupt');
    }
  };
  const notFound = await collectFileActivity(ctxOf(brokenQuery), { sessionId: 'missing' });
  assert.equal(notFound.supported, true);
  assert.equal(notFound.found, false);
  assert.match(notFound.reason, /读取不到/);
  assert.deepEqual(notFound.activities, []);
});

/* ------------------------------ 控制台操作 ------------------------------ */

test('控制台操作：files.activity 注册、参数校验、上下文缺失与卸载', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-files-'));
  try {
    const runtime = createRuntime(
      {
        dataDir: join(root, 'data'),
        tiangongHome: join(root, 'home'),
        workspace: WORKSPACE
      },
      { version: '0.25.5' }
    );
    const dispose = registerFileConsoleOps(runtime, ctxOf(makeQuery({ id: 's1', cwd: WORKSPACE }, basicEvents())));
    try {
      const op = getConsoleOp('files.activity');
      assert.ok(op, '缺少 files.activity 操作');
      const data = await op.handler(runtime, { sessionId: 's1', order: 'path', groupBy: 'tool', limit: 10 });
      assert.equal(data.supported, true);
      assert.equal(data.found, true);
      assert.equal(data.order, 'path');
      assert.equal(data.groupBy, 'tool');
      assert.ok(data.activities.length > 0);

      await assert.rejects(
        async () => op.handler(runtime, { sessionId: 's1', order: 'bogus' }),
        (error) => error && error.code === 'INVALID_ARGUMENT'
      );
      await assert.rejects(
        async () => op.handler(runtime, { sessionId: 's1', groupBy: 'bogus' }),
        (error) => error && error.code === 'INVALID_ARGUMENT'
      );
      await assert.rejects(
        async () => op.handler(runtime, {}),
        (error) => error && error.code === 'INVALID_ARGUMENT'
      );
    } finally {
      dispose();
    }
    assert.equal(getConsoleOp('files.activity'), undefined, '卸载后操作应注销');

    // 没有宿主上下文时明确降级，不伪造空结果。
    const disposeNoCtx = registerFileConsoleOps(runtime, undefined);
    try {
      const data = await getConsoleOp('files.activity').handler(runtime, { sessionId: 's1' });
      assert.equal(data.supported, false);
      assert.match(data.reason, /宿主上下文/);
    } finally {
      disposeNoCtx();
    }

    // 会话头没有工作区时用运行时配置的工作区兜底。
    const disposeFallback = registerFileConsoleOps(runtime, ctxOf(makeQuery({ id: 's7' }, [])));
    try {
      const data = await getConsoleOp('files.activity').handler(runtime, { sessionId: 's7' });
      assert.equal(data.workspaceRoot, normalize(WORKSPACE));
    } finally {
      disposeFallback();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------ 客户端产物与源码 ------------------------------ */

test('客户端构建：含 FilesPanel，只用宿主 React，无危险 DOM 与 emoji', async () => {
  const unminified = await buildClient(false);
  assertCleanText('未压缩客户端产物', unminified);
  assert.ok(!DANGEROUS_DOM.test(unminified), '客户端产物不应包含 innerHTML/outerHTML/insertAdjacentHTML');
  assert.match(unminified, /\bFilesPanel\b/, '产物必须包含 FilesPanel 组件');
  assert.match(unminified, /文件与命令/, '产物必须包含「文件与命令」一节');
  assert.match(unminified, /require\("react"\)/);
  // 浮层 portal 需要宿主提供的 react-dom，但仍不允许内联实现。
  assert.ok(!/react-dom\.production/.test(unminified));

  const minified = await buildClient(true);
  assertCleanText('客户端产物', minified);
  assert.ok(!DANGEROUS_DOM.test(minified), '压缩产物不应包含危险 DOM API');
  assert.ok(!/react-dom\.production/.test(minified));
  assert.match(minified, /require\("react"\)/);

  const exported = materialize(minified, () => fakeReact());
  assert.equal(typeof exported.apply, 'function');
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(key, callback) {
        injected.push(key);
        callback();
        return () => {};
      },
      register(options, component) {
        registered.push({ options, component });
        return () => {};
      }
    }
  };
  exported.apply(ctx);
  assert.deepEqual(injected, [
    'settings.section',
    'conversation.session.panel.section',
    'conversation.input.right',
    'conversation.input.overlay'
  ]);
  const settingsEntry = registered.find((entry) => entry.options.name === 'settings.section' && entry.options.id === 'tiangong');
  assert.ok(settingsEntry);
  assert.equal(settingsEntry.component, exported.TiangongSettings);
});

test('客户端源码：index.js 挂载文件与命令一节，组件只用主题变量且无危险 API', () => {
  const indexSource = readFileSync(join(clientDir, 'index.js'), 'utf8');
  assertCleanText('src/hosts/dsh/client/index.js', indexSource);
  assert.match(indexSource, /import \{ FilesPanel \} from '\.\/files-panel\.js'/, 'index.js 应导入 FilesPanel');
  const settingsStart = indexSource.indexOf('export function TiangongSettings');
  assert.ok(settingsStart >= 0, '缺少 TiangongSettings');
  assert.match(indexSource.slice(settingsStart), /FilesPanel/, '设置页天工分区应渲染 FilesPanel');

  const panelSource = readFileSync(join(clientDir, 'files-panel.js'), 'utf8');
  assertCleanText('src/hosts/dsh/client/files-panel.js', panelSource);
  assert.ok(!DANGEROUS_DOM.test(panelSource.replace(/\/\*[\s\S]*?\*\//g, '')), '面板代码不应使用危险 DOM API');
  const styleFragments = panelSource.match(/var\(--[a-z0-9-]+\)/g) || [];
  for (const fragment of styleFragments) {
    assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `面板引用了非主题变量 ${fragment}`);
  }
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(panelSource), '面板不应写死十六进制颜色');
  assert.ok(!/\brgba?\(/.test(panelSource), '面板不应写死 rgb/rgba 颜色');
  assert.ok(!/\bfetch\s*\(/.test(panelSource), '面板不应直接调用 fetch，应复用 api.js');
  assert.ok(/from '\.\/api\.js'/.test(panelSource), '面板必须从 ./api.js 引入共享封装');

  const activitySource = readFileSync(join(hostDir, 'file-activity.mjs'), 'utf8');
  assertCleanText('src/hosts/dsh/file-activity.mjs', activitySource);
  assert.match(activitySource, /export async function collectFileActivity/);
  assert.match(activitySource, /FILE_ACTIVITY_LIMITS/);
});
