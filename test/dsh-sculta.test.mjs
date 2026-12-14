/**
 * E08 Sculta 3D 的无引擎部分实测：入口探测、调用计划、越界拒绝、输出解析、误触发反例。
 * 真正跑引擎的几何校验与四视图导出本机没有引擎，明确记为不支持。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SCULTA_EXPORT_FORMATS,
  detectEngine,
  isNonModelingRequest,
  parseInspectOutput,
  parseLintOutput,
  pathInsideWorkspace,
  planScultaCall
} from '../src/hosts/dsh/sculta.mjs';

function makeEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-sculta-${tag}-`));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { root, workspace };
}

test('引擎探测：没有本地可执行文件且 npx 未确认时明确不可用', () => {
  const { root } = makeEnv('detect');
  try {
    const none = detectEngine({ npxAvailable: false });
    assert.equal(none.available, false);
    assert.match(none.reason, /不可用/);

    const viaNpx = detectEngine({ npxAvailable: true });
    assert.equal(viaNpx.available, true);
    assert.equal(viaNpx.kind, 'npx');

    const fakeBinary = join(root, 'sculta.exe');
    writeFileSync(fakeBinary, 'stub', 'utf8');
    const local = detectEngine({ localBinary: fakeBinary });
    assert.equal(local.available, true);
    assert.equal(local.kind, 'local');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('调用计划：白名单子命令、参数数组传递、导出格式与单位受限', () => {
  const { root, workspace } = makeEnv('plan');
  try {
    writeFileSync(join(workspace, 'part.sculta'), '// 模型脚本', 'utf8');
    const plan = planScultaCall({
      subcommand: 'eval',
      workspaceRoot: workspace,
      script: 'part.sculta',
      flags: ['--strict', '--critique'],
      format: 'step',
      unit: 'mm',
      outputs: ['out/part.step']
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.command, ['npx', '-y', 'sculta-3d', 'eval', 'part.sculta', '--strict', '--critique', '--format', 'step', '--unit', 'mm', '--out', 'out/part.step']);
    assert.deepEqual(plan.artifacts, ['model.step', 'out/part.step']);

    assert.equal(planScultaCall({ subcommand: 'rm', workspaceRoot: workspace }).ok, false);
    assert.equal(planScultaCall({ subcommand: 'export', workspaceRoot: workspace, format: 'fbx' }).ok, false);
    assert.equal(planScultaCall({ subcommand: 'eval', workspaceRoot: workspace, flags: ['--strict; rm -rf /'] }).ok, false);
    assert.equal(planScultaCall({ subcommand: 'eval', workspaceRoot: workspace, script: join(root, 'outside.sculta') }).ok, false);
    assert.equal(planScultaCall({ subcommand: 'eval', workspaceRoot: workspace, outputs: [join(root, 'x.glb')] }).ok, false);
    assert.ok(SCULTA_EXPORT_FORMATS.includes('3mf'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('路径判定：工作区内为真，越界与无根为假', () => {
  const { root, workspace } = makeEnv('path');
  try {
    assert.equal(pathInsideWorkspace(workspace, 'a/b.sculta'), true);
    assert.equal(pathInsideWorkspace(workspace, join(workspace, 'x')), true);
    assert.equal(pathInsideWorkspace(workspace, join(root, 'other')), false);
    assert.equal(pathInsideWorkspace('', 'a.sculta'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('输出解析：lint 与 inspect 结构不符时如实降级，不编造几何结论', () => {
  const lint = parseLintOutput(JSON.stringify({
    errors: [{ message: '孔位重叠', line: 12 }],
    warnings: ['壁厚偏低'],
    stats: { faces: 120 }
  }));
  assert.equal(lint.ok, true);
  assert.deepEqual(lint.errors, [{ message: '孔位重叠', line: 12 }]);
  assert.deepEqual(lint.warnings, [{ message: '壁厚偏低', line: null }]);
  assert.deepEqual(lint.stats, { faces: 120 });

  assert.equal(parseLintOutput('not json').ok, false);
  assert.equal(parseLintOutput('').ok, false);

  const inspect = parseInspectOutput(JSON.stringify({
    watertight: true,
    volume: 1234.5,
    triangles: 512,
    bounds: { min: [0, 0, 0], max: [10, 20, '30'] }
  }));
  assert.equal(inspect.ok, true);
  assert.equal(inspect.watertight, true);
  assert.equal(inspect.volume, 1234.5);
  assert.deepEqual(inspect.bounds.max, [10, 20, 30]);

  const degraded = parseInspectOutput(JSON.stringify({ volume: 'unknown' }));
  assert.equal(degraded.watertight, null);
  assert.equal(degraded.volume, null);
  assert.equal(degraded.bounds, null);
});

test('误触发反例：有机角色、场景交互与普通请求都不进 3D 引擎', () => {
  assert.equal(isNonModelingRequest('帮我做一个支架外壳的 .sculta 脚本').modeling, true);
  assert.equal(isNonModelingRequest('给这个角色做骨骼蒙皮绑定').modeling, false);
  assert.equal(isNonModelingRequest('用 Three.js 写一个场景交互').modeling, false);
  assert.equal(isNonModelingRequest('整理一下今天的周报').modeling, false);
});
