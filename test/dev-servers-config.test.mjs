import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  deleteServerConfig,
  loadWorkspaceServerConfigs,
  normalizeWorkspaceRoot,
  resolveSafeCwd,
  saveServerGroups,
  upsertServerConfig,
  validateServerConfig,
  workspaceHash
} from '../src/modules/dev-servers/config.mjs';
import { detectWorkspaceServers } from '../src/modules/dev-servers/detector.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('normalizeWorkspaceRoot 与 workspaceHash: 盘符/分隔符/尾分隔符归一化一致', () => {
  const root = makeTempDir('tg-ws-norm-');
  try {
    const normA = normalizeWorkspaceRoot(root);
    const slashVariant = root.replace(/\\/g, '/') + '/';
    const normB = normalizeWorkspaceRoot(slashVariant);
    assert.equal(normA, normB);
    assert.equal(workspaceHash(root), workspaceHash(slashVariant));
    assert.match(workspaceHash(root), /^[a-f0-9]{16}$/);

    if (process.platform === 'win32' && /^[a-z]:/i.test(root)) {
      const upperVariant = root[0].toUpperCase() + root.slice(1) + '\\';
      assert.equal(normalizeWorkspaceRoot(upperVariant), normA);
      assert.equal(workspaceHash(upperVariant), workspaceHash(root));
    }

    assert.throws(() => normalizeWorkspaceRoot(''), /不能为空/);
    assert.throws(() => normalizeWorkspaceRoot(join(root, 'missing-dir')), /不存在/);

    const filePath = join(root, 'plain.txt');
    writeFileSync(filePath, 'ok', 'utf8');
    assert.throws(() => normalizeWorkspaceRoot(filePath), /不是有效目录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSafeCwd: 支持工作区内已有与新建子目录，拦截穿越与符号链接逃逸', () => {
  const base = makeTempDir('tg-ws-cwd-');
  const ws = join(base, 'workspace');
  const outside = join(base, 'outside');
  try {
    mkdirSync(join(ws, 'apps', 'web'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const realWs = realpathSync(ws);
    assert.equal(resolveSafeCwd(ws), realWs);
    assert.equal(resolveSafeCwd(ws, '.'), realWs);
    assert.equal(resolveSafeCwd(ws, 'apps/web'), join(realWs, 'apps', 'web'));
    assert.equal(
      resolveSafeCwd(ws, 'apps/new-app/nested'),
      join(realWs, 'apps', 'new-app', 'nested')
    );

    assert.throws(() => resolveSafeCwd(ws, '../../outside'), /超出工作区边界/);
    assert.throws(() => resolveSafeCwd(ws, outside), /超出工作区边界/);
    assert.throws(() => resolveSafeCwd(ws, 'apps\0web'), /非法/);

    const linkPath = join(ws, 'escape-link');
    symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => resolveSafeCwd(ws, 'escape-link'), /超出工作区边界/);
    assert.throws(() => resolveSafeCwd(ws, 'escape-link/sub'), /超出工作区边界/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('validateServerConfig: 校验合法项与安全边界拒绝', () => {
  const ws = makeTempDir('tg-ws-val-');
  try {
    mkdirSync(join(ws, 'apps', 'api'), { recursive: true });

    const cmdCfg = validateServerConfig(
      {
        name: '  api  ',
        runtimeExecutable: 'dotnet',
        runtimeArgs: ['run', '--port', 5088],
        cwd: 'apps/api',
        port: 5088,
        autoPort: false,
        env: { ASPNETCORE_ENVIRONMENT: 'Development', RETRY: 3 },
        autoVerify: true
      },
      ws
    );
    assert.equal(cmdCfg.name, 'api');
    assert.equal(cmdCfg.runtimeExecutable, 'dotnet');
    assert.deepEqual(cmdCfg.runtimeArgs, ['run', '--port', '5088']);
    assert.equal(cmdCfg.cwd, 'apps/api');
    assert.equal(cmdCfg.port, 5088);
    assert.equal(cmdCfg.autoPort, false);
    assert.deepEqual(cmdCfg.env, { ASPNETCORE_ENVIRONMENT: 'Development', RETRY: '3' });
    assert.equal(cmdCfg.autoVerify, true);

    const urlCfg = validateServerConfig(
      {
        name: 'external-ui',
        url: 'http://[::1]:5173/app'
      },
      ws
    );
    assert.equal(urlCfg.url, 'http://[::1]:5173/app');
    assert.equal(urlCfg.autoPort, true);
    assert.equal(urlCfg.port, null);

    // 拒绝非法输入
    assert.throws(() => validateServerConfig({ name: '', runtimeExecutable: 'node' }, ws));
    assert.throws(() => validateServerConfig({ name: 'a'.repeat(65), runtimeExecutable: 'node' }, ws));
    assert.throws(() => validateServerConfig({ name: 'bad\x07name', runtimeExecutable: 'node' }, ws));
    assert.throws(() => validateServerConfig({ name: 'missing-cmd' }, ws));
    assert.throws(() => validateServerConfig({ name: 'bad-exec', runtimeExecutable: 'node\nwhoami' }, ws));
    assert.throws(() =>
      validateServerConfig({ name: 'bad-arg', runtimeExecutable: 'node', runtimeArgs: ['ok', 'bad\nline'] }, ws)
    );
    assert.throws(() =>
      validateServerConfig({ name: 'too-many-args', runtimeExecutable: 'node', runtimeArgs: Array(65).fill('x') }, ws)
    );
    assert.throws(() => validateServerConfig({ name: 'bad-cwd', runtimeExecutable: 'node', cwd: '../../outside' }, ws));
    assert.throws(() => validateServerConfig({ name: 'bad-port', runtimeExecutable: 'node', port: 70000 }, ws));
    assert.throws(() => validateServerConfig({ name: 'bad-url-scheme', url: 'file:///etc/passwd' }, ws));
    assert.throws(() => validateServerConfig({ name: 'bad-url-host', url: 'https://example.com:3000' }, ws));
    assert.throws(() => validateServerConfig({ name: 'bad-url-cred', url: 'http://user:pass@localhost:3000' }, ws));
    assert.throws(() =>
      validateServerConfig({ name: 'bad-env-key', runtimeExecutable: 'node', env: { 'BAD-KEY': '1' } }, ws)
    );
    assert.throws(() =>
      validateServerConfig({ name: 'bad-env-val', runtimeExecutable: 'node', env: { OK_KEY: 'a'.repeat(4097) } }, ws)
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('双源配置读写: launch.json 无损回写扩展字段、私密配置覆盖与精确删除', () => {
  const base = makeTempDir('tg-ws-dual-');
  const ws = join(base, 'repo');
  const dataDir = join(base, 'plugin-data');
  try {
    mkdirSync(join(ws, '.claude'), { recursive: true });
    const launchPath = join(ws, '.claude', 'launch.json');
    const initialLaunch = {
      version: '0.0.1',
      customRootMeta: 'keep-root',
      configurations: [
        {
          name: 'api',
          runtimeExecutable: 'dotnet',
          runtimeArgs: ['run'],
          port: 5000,
          autoVerify: true,
          customVendorField: { nested: 1 }
        },
        {
          name: 'web',
          runtimeExecutable: 'pnpm',
          runtimeArgs: ['run', 'dev'],
          port: 5173
        }
      ]
    };
    writeFileSync(launchPath, JSON.stringify(initialLaunch, null, 2) + '\n', 'utf8');

    const loaded1 = loadWorkspaceServerConfigs(ws, { dataDir });
    assert.equal(loaded1.configs.length, 2);
    assert.equal(loaded1.configs[0].source, 'launch.json');
    assert.equal(loaded1.configs[0].autoVerify, true);

    // 修改 web 项，检查 api 条目扩展字段与根元字段无损保留且无 BOM
    const up1 = upsertServerConfig(
      ws,
      { name: 'web', runtimeExecutable: 'pnpm', runtimeArgs: ['run', 'dev'], port: 5174 },
      { target: 'launch.json', dataDir }
    );
    assert.equal(up1.source, 'launch.json');
    const rawAfterBuf = readFileSync(launchPath);
    assert.equal(rawAfterBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);
    const parsedAfter = JSON.parse(rawAfterBuf.toString('utf8'));
    assert.equal(parsedAfter.version, '0.0.1');
    assert.equal(parsedAfter.customRootMeta, 'keep-root');
    assert.equal(parsedAfter.configurations[0].autoVerify, true);
    assert.deepEqual(parsedAfter.configurations[0].customVendorField, { nested: 1 });
    assert.equal(parsedAfter.configurations[1].port, 5174);

    // 私密配置覆盖同名 web 并追加 worker
    upsertServerConfig(
      ws,
      { name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5179 },
      { target: 'private', dataDir }
    );
    upsertServerConfig(
      ws,
      { name: 'worker', runtimeExecutable: 'node', runtimeArgs: ['worker.mjs'] },
      { target: 'private', dataDir }
    );

    const loaded2 = loadWorkspaceServerConfigs(ws, { dataDir });
    assert.equal(loaded2.configs.length, 3);
    const webEntry = loaded2.configs.find((c) => c.name === 'web');
    assert.equal(webEntry.source, 'private');
    assert.equal(webEntry.overridesShared, true);
    assert.equal(webEntry.port, 5179);

    // auto 删除优先删 private 覆盖，还原出共享源 web
    const delAuto = deleteServerConfig(ws, 'web', { target: 'auto', dataDir });
    assert.equal(delAuto.deleted, true);
    assert.equal(delAuto.source, 'private');
    const restoredWeb = delAuto.configs.find((c) => c.name === 'web');
    assert.equal(restoredWeb.source, 'launch.json');
    assert.equal(restoredWeb.port, 5174);
    assert.equal(restoredWeb.overridesShared, undefined);

    // 按来源精确删除 shared web
    const delShared = deleteServerConfig(ws, 'web', { target: 'launch.json', dataDir });
    assert.equal(delShared.deleted, true);
    assert.equal(delShared.source, 'launch.json');
    assert.equal(delShared.configs.some((c) => c.name === 'web'), false);

    // 删除不存在的项
    const delMiss = deleteServerConfig(ws, 'nonexistent', { target: 'auto', dataDir });
    assert.equal(delMiss.deleted, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('detectWorkspaceServers: 自动探测 Node/.NET/Python/Docker 四类生态并过滤已存在项', () => {
  const base = makeTempDir('tg-ws-detect-');
  try {
    // 1. Node + pnpm + vite
    const nodeWs = join(base, 'node-vite');
    mkdirSync(join(nodeWs, 'node_modules', 'fake'), { recursive: true });
    writeFileSync(join(nodeWs, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    writeFileSync(
      join(nodeWs, 'package.json'),
      JSON.stringify({ name: '@demo/frontend', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^5.0.0' } }),
      'utf8'
    );
    writeFileSync(
      join(nodeWs, 'node_modules', 'fake', 'package.json'),
      JSON.stringify({ name: 'ignored', scripts: { dev: 'vite' } }),
      'utf8'
    );
    const nodeDetected = detectWorkspaceServers(nodeWs);
    assert.equal(nodeDetected.length, 1);
    assert.equal(nodeDetected[0].detected, true);
    assert.equal(nodeDetected[0].runtimeExecutable, 'pnpm');
    assert.deepEqual(nodeDetected[0].runtimeArgs, ['run', 'dev']);
    assert.equal(nodeDetected[0].port, 5173);

    // 2. .NET launchSettings.json + Web SDK 兜底
    const dotnetWs = join(base, 'dotnet-app');
    mkdirSync(join(dotnetWs, 'Properties'), { recursive: true });
    writeFileSync(join(dotnetWs, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>', 'utf8');
    writeFileSync(
      join(dotnetWs, 'Properties', 'launchSettings.json'),
      JSON.stringify({
        profiles: {
          'IIS Express': { commandName: 'IISExpress', launchBrowser: true },
          App: {
            commandName: 'Project',
            applicationUrl: 'https://localhost:7088;http://localhost:5088'
          }
        }
      }),
      'utf8'
    );
    const dotnetDetected = detectWorkspaceServers(dotnetWs);
    assert.equal(dotnetDetected.length, 1);
    assert.equal(dotnetDetected[0].runtimeExecutable, 'dotnet');
    assert.deepEqual(dotnetDetected[0].runtimeArgs, ['run', '--launch-profile', 'App']);
    assert.equal(dotnetDetected[0].port, 5088);

    const dotnetFallbackWs = join(base, 'dotnet-fallback');
    mkdirSync(join(dotnetFallbackWs, 'Properties'), { recursive: true });
    writeFileSync(join(dotnetFallbackWs, 'Api.CSPROJ'), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>', 'utf8');
    writeFileSync(join(dotnetFallbackWs, 'Properties', 'launchSettings.json'), JSON.stringify({ profiles: [] }), 'utf8');
    const fallbackDetected = detectWorkspaceServers(dotnetFallbackWs);
    assert.equal(fallbackDetected.length, 1);
    assert.equal(fallbackDetected[0].name, 'Api');
    assert.equal(fallbackDetected[0].runtimeExecutable, 'dotnet');
    assert.deepEqual(fallbackDetected[0].runtimeArgs, ['run']);

    // 3. Python (Django / FastAPI / Flask)
    const djangoWs = join(base, 'py-django');
    mkdirSync(djangoWs, { recursive: true });
    writeFileSync(join(djangoWs, 'manage.py'), '#!/usr/bin/env python\n', 'utf8');
    const djangoDetected = detectWorkspaceServers(djangoWs);
    assert.equal(djangoDetected.length, 1);
    assert.equal(djangoDetected[0].runtimeExecutable, 'python');
    assert.deepEqual(djangoDetected[0].runtimeArgs, ['manage.py', 'runserver']);
    assert.equal(djangoDetected[0].port, 8000);

    const fastapiWs = join(base, 'py-fastapi');
    mkdirSync(join(fastapiWs, 'app'), { recursive: true });
    writeFileSync(join(fastapiWs, 'pyproject.toml'), 'dependencies = ["fastapi", "uvicorn"]\n', 'utf8');
    writeFileSync(join(fastapiWs, 'app', 'main.py'), 'app = object()\n', 'utf8');
    const fastapiDetected = detectWorkspaceServers(fastapiWs);
    assert.equal(fastapiDetected.length, 1);
    assert.equal(fastapiDetected[0].runtimeExecutable, 'uvicorn');
    assert.deepEqual(fastapiDetected[0].runtimeArgs, ['app.main:app', '--reload']);
    assert.equal(fastapiDetected[0].port, 8000);

    const flaskWs = join(base, 'py-flask');
    mkdirSync(flaskWs, { recursive: true });
    writeFileSync(join(flaskWs, 'requirements.txt'), 'flask==3.0.0\n', 'utf8');
    const flaskDetected = detectWorkspaceServers(flaskWs);
    assert.equal(flaskDetected.length, 1);
    assert.equal(flaskDetected[0].runtimeExecutable, 'flask');
    assert.deepEqual(flaskDetected[0].runtimeArgs, ['run']);
    assert.equal(flaskDetected[0].port, 5000);

    // 4. Docker Compose + existingNames 跳过 + monorepo 子目录 cwd
    const monoWs = join(base, 'mono');
    mkdirSync(join(monoWs, 'apps', 'web'), { recursive: true });
    mkdirSync(join(monoWs, 'packages', 'web'), { recursive: true });
    writeFileSync(join(monoWs, 'docker-compose.yml'), 'services: {}\n', 'utf8');
    writeFileSync(
      join(monoWs, 'apps', 'web', 'package.json'),
      JSON.stringify({ name: 'web', scripts: { start: 'next start --port 3100' }, dependencies: { next: '15.0.0' } }),
      'utf8'
    );
    writeFileSync(
      join(monoWs, 'packages', 'web', 'package.json'),
      JSON.stringify({ name: 'web', scripts: { dev: 'vite' }, devDependencies: { vite: '5.0.0' } }),
      'utf8'
    );
    // 损坏 JSON 应 Fail-Open 跳过不抛错
    mkdirSync(join(monoWs, 'backend'), { recursive: true });
    writeFileSync(join(monoWs, 'backend', 'package.json'), '{bad json', 'utf8');

    const monoAll = detectWorkspaceServers(monoWs);
    const composeItem = monoAll.find((d) => d.runtimeExecutable === 'docker');
    assert.ok(composeItem);
    assert.deepEqual(composeItem.runtimeArgs, ['compose', 'up']);
    assert.equal(composeItem.port, null);
    assert.equal(composeItem.autoPort, false);

    const webItems = monoAll.filter((d) => d.runtimeExecutable !== 'docker');
    assert.equal(webItems.length, 2);
    assert.notEqual(webItems[0].name, webItems[1].name);
    assert.equal(webItems[0].cwd, 'apps/web');
    assert.equal(webItems[0].port, 3100);

    const skippedExisting = detectWorkspaceServers(monoWs, { existingNames: new Set(['web']) });
    assert.equal(skippedExisting.some((d) => d.name === 'web'), false);

    const skippedNode = detectWorkspaceServers(nodeWs, { existingNames: new Set(['frontend']) });
    assert.equal(skippedNode.length, 0);

    // 5. yarn / bun / npm 包管理器与目录扫描上限 40 校验
    const pmWs = join(base, 'pm-variants');
    mkdirSync(join(pmWs, 'frontend'), { recursive: true });
    mkdirSync(join(pmWs, 'client'), { recursive: true });
    mkdirSync(join(pmWs, 'server'), { recursive: true });
    writeFileSync(join(pmWs, 'frontend', 'yarn.lock'), '', 'utf8');
    writeFileSync(
      join(pmWs, 'frontend', 'package.json'),
      JSON.stringify({ name: 'fe', scripts: { dev: 'astro dev' } }),
      'utf8'
    );
    writeFileSync(join(pmWs, 'client', 'bun.lock'), '', 'utf8');
    writeFileSync(
      join(pmWs, 'client', 'package.json'),
      JSON.stringify({ name: 'cl', scripts: { serve: 'ng serve' } }),
      'utf8'
    );
    writeFileSync(
      join(pmWs, 'server', 'package.json'),
      JSON.stringify({ name: 'sv', scripts: { start: 'node index.js -p 8765' } }),
      'utf8'
    );
    const pmDetected = detectWorkspaceServers(pmWs);
    const fe = pmDetected.find((d) => d.name === 'fe');
    const cl = pmDetected.find((d) => d.name === 'cl');
    const sv = pmDetected.find((d) => d.name === 'sv');
    assert.equal(fe.runtimeExecutable, 'yarn');
    assert.equal(fe.port, 4321);
    assert.equal(cl.runtimeExecutable, 'bun');
    assert.equal(cl.port, 4200);
    assert.equal(sv.runtimeExecutable, 'npm');
    assert.equal(sv.port, 8765);

    const largeWs = join(base, 'large-monorepo');
    mkdirSync(largeWs, { recursive: true });
    for (let i = 0; i < 50; i++) {
      const sub = join(largeWs, `svc-${String(i).padStart(2, '0')}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(sub, 'package.json'),
        JSON.stringify({ name: `svc-${i}`, scripts: { dev: 'vite' } }),
        'utf8'
      );
    }
    const cappedDetected = detectWorkspaceServers(largeWs);
    assert.ok(cappedDetected.length <= 40);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('F1 配置 Schema: dependsOn / readyCheck / autoRestart 校验与单条容错跳过', () => {
  const base = makeTempDir('tg-ws-f1-');
  const ws = join(base, 'repo');
  const dataDir = join(base, 'data');
  try {
    mkdirSync(join(ws, '.claude'), { recursive: true });

    const validFull = validateServerConfig(
      {
        name: 'web',
        runtimeExecutable: 'node',
        runtimeArgs: ['server.mjs'],
        port: 3000,
        dependsOn: ['api', ' api ', 'db'],
        readyCheck: { type: 'http', path: '/health', expectStatus: [200, 299], timeoutSec: 15 },
        autoRestart: { enabled: true, maxRetries: 4, backoffMs: 500, maxBackoffMs: 10000 }
      },
      ws
    );
    assert.deepEqual(validFull.dependsOn, ['api', 'db']);
    assert.deepEqual(validFull.readyCheck, {
      type: 'http',
      path: '/health',
      expectStatus: [200, 299],
      timeoutSec: 15
    });
    assert.deepEqual(validFull.autoRestart, {
      enabled: true,
      maxRetries: 4,
      backoffMs: 500,
      maxBackoffMs: 10000
    });

    const validLogRegex = validateServerConfig(
      {
        name: 'worker',
        runtimeExecutable: 'node',
        readyCheck: { type: 'logRegex', pattern: 'Now listening on' },
        autoRestart: { enabled: false }
      },
      ws
    );
    assert.deepEqual(validLogRegex.readyCheck, { type: 'logRegex', pattern: 'Now listening on' });
    assert.deepEqual(validLogRegex.autoRestart, {
      enabled: false,
      maxRetries: 3,
      backoffMs: 1000,
      maxBackoffMs: 30000
    });

    // 默认 expectStatus
    const httpDefaultStatus = validateServerConfig(
      { name: 'api', runtimeExecutable: 'node', readyCheck: { type: 'http', path: '/readyz' } },
      ws
    );
    assert.deepEqual(httpDefaultStatus.readyCheck.expectStatus, [200, 299]);

    // 非法 dependsOn 拒绝
    assert.throws(() => validateServerConfig({ name: 'a', runtimeExecutable: 'node', dependsOn: ['a'] }, ws));
    assert.throws(() => validateServerConfig({ name: 'a', runtimeExecutable: 'node', dependsOn: [123] }, ws));
    assert.throws(() =>
      validateServerConfig({ name: 'a', runtimeExecutable: 'node', dependsOn: Array(17).fill('x') }, ws)
    );
    assert.throws(() =>
      validateServerConfig({ name: 'a', runtimeExecutable: 'node', dependsOn: ['x'.repeat(65)] }, ws)
    );

    // 非法 readyCheck 拒绝
    assert.throws(() =>
      validateServerConfig({ name: 'a', runtimeExecutable: 'node', readyCheck: { type: 'tcp' } }, ws)
    );
    assert.throws(() =>
      validateServerConfig({ name: 'a', runtimeExecutable: 'node', readyCheck: { type: 'http', path: 'no-slash' } }, ws)
    );
    assert.throws(() =>
      validateServerConfig(
        { name: 'a', runtimeExecutable: 'node', readyCheck: { type: 'http', path: '/ok', expectStatus: [300, 200] } },
        ws
      )
    );
    assert.throws(() =>
      validateServerConfig(
        { name: 'a', runtimeExecutable: 'node', readyCheck: { type: 'http', path: '/ok', timeoutSec: 121 } },
        ws
      )
    );
    assert.throws(() =>
      validateServerConfig(
        { name: 'a', runtimeExecutable: 'node', readyCheck: { type: 'logRegex', pattern: '[invalid(' } },
        ws
      )
    );

    // 非法 autoRestart 拒绝
    assert.throws(() =>
      validateServerConfig(
        { name: 'a', runtimeExecutable: 'node', autoRestart: { enabled: 'yes' } },
        ws
      )
    );
    assert.throws(() =>
      validateServerConfig(
        { name: 'a', runtimeExecutable: 'node', autoRestart: { enabled: true, backoffMs: 2000, maxBackoffMs: 1000 } },
        ws
      )
    );

    // extractValidConfigs 单条损坏跳过、其余可用
    writeFileSync(
      join(ws, '.claude', 'launch.json'),
      JSON.stringify({
        version: '0.0.1',
        configurations: [
          { name: 'good', runtimeExecutable: 'node', dependsOn: ['other'] },
          { name: 'bad-self-dep', runtimeExecutable: 'node', dependsOn: ['bad-self-dep'] },
          { name: 'bad-regex', runtimeExecutable: 'node', readyCheck: { type: 'logRegex', pattern: '[' } }
        ]
      }),
      'utf8'
    );
    const loaded = loadWorkspaceServerConfigs(ws, { dataDir });
    assert.deepEqual(loaded.configs.map((c) => c.name), ['good']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('F1 服务组 groups: 双源合并覆盖、无效组跳过、saveServerGroups 与无损保留', () => {
  const base = makeTempDir('tg-ws-groups-');
  const ws = join(base, 'repo');
  const dataDir = join(base, 'data');
  try {
    mkdirSync(join(ws, '.claude'), { recursive: true });
    const launchPath = join(ws, '.claude', 'launch.json');
    writeFileSync(
      launchPath,
      JSON.stringify({
        version: '0.0.1',
        configurations: [
          { name: 'api', runtimeExecutable: 'node', runtimeArgs: ['api.mjs'] },
          { name: 'web', runtimeExecutable: 'node', runtimeArgs: ['web.mjs'] }
        ],
        groups: {
          fullstack: ['api', 'web', 'api'],
          'bad group name!': ['api'],
          ['__proto__']: ['api'],
          empty: []
        }
      }),
      'utf8'
    );

    const loaded1 = loadWorkspaceServerConfigs(ws, { dataDir });
    assert.deepEqual(loaded1.groups, { fullstack: ['api', 'web'] });
    assert.equal(loaded1.groupSources.fullstack.source, 'launch.json');

    // private 同名组覆盖 launch.json，新增私有组
    const savedPriv = saveServerGroups(
      ws,
      'private',
      {
        fullstack: ['web'],
        localOnly: ['api']
      },
      { dataDir }
    );
    assert.deepEqual(savedPriv.groups, {
      fullstack: ['web'],
      localOnly: ['api']
    });
    assert.equal(savedPriv.groupSources.fullstack.source, 'private');
    assert.equal(savedPriv.groupSources.fullstack.overridesShared, true);

    // saveServerGroups 写入 launch.json 保留原有 configurations
    const savedShared = saveServerGroups(
      ws,
      'launch.json',
      {
        backend: ['api', 'api']
      },
      { dataDir }
    );
    assert.deepEqual(savedShared.targetGroups, { backend: ['api'] });
    const rawLaunch = JSON.parse(readFileSync(launchPath, 'utf8'));
    assert.equal(rawLaunch.configurations.length, 2);
    assert.deepEqual(rawLaunch.groups, { backend: ['api'] });

    // upsertServerConfig 与 deleteServerConfig 均保留顶层 groups 不被丢弃
    upsertServerConfig(
      ws,
      { name: 'worker', runtimeExecutable: 'node', runtimeArgs: ['w.mjs'] },
      { target: 'launch.json', dataDir }
    );
    const afterUpsert = JSON.parse(readFileSync(launchPath, 'utf8'));
    assert.deepEqual(afterUpsert.groups, { backend: ['api'] });

    deleteServerConfig(ws, 'worker', { target: 'launch.json', dataDir });
    const afterDelete = JSON.parse(readFileSync(launchPath, 'utf8'));
    assert.deepEqual(afterDelete.groups, { backend: ['api'] });

    // saveServerGroups 严格校验非法组名与超限成员
    assert.throws(() => saveServerGroups(ws, 'launch.json', { 'bad name': ['api'] }, { dataDir }));
    assert.throws(() => saveServerGroups(ws, 'launch.json', JSON.parse('{"__proto__": ["api"]}'), { dataDir }));
    assert.throws(() => saveServerGroups(ws, 'launch.json', { ok: [] }, { dataDir }));
    assert.throws(() =>
      saveServerGroups(ws, 'launch.json', { ok: Array(33).fill('api') }, { dataDir })
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
