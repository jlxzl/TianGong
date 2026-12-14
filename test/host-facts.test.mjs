/**
 * 宿主事实层（src/core/host-facts.mjs）单测
 *
 * 覆盖：
 * 1. 纯判定常量与函数与 Antigravity 数据库访问层导出逐项一致（同一批输入两边结果相同）
 * 2. 目标成员解析复用同一实现，包装函数与数据库访问层导出结果一致
 * 3. 未注册提供者时 7 个包装返回安全默认且绝不抛异常
 * 4. 提供者注册 / 恢复的幂等与 disposer 语义
 * 5. 依赖隔离：守卫模块与记忆工具入口打包后都不再包含 Antigravity 数据库访问层（本次重构的核心验收）
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import * as agDb from '../src/core/antigravity-db.mjs';
import {
  BUILTIN_SUBAGENT_NAMES,
  MONITOR_NAME_REGEX,
  emptyHostHierarchy,
  emptyHostQuota,
  emptyHostSwarmChildren,
  getHostFactsProvider,
  hasAutomationTag,
  hostConversationSummaries,
  hostHasRunning,
  hostHierarchy,
  hostLatestGeneration,
  hostQuotaSamples,
  hostRoot,
  hostSwarmChildren,
  isAutomationHookPayload,
  isAutomationSourceString,
  isReviewWorkerName,
  isSwarmSystemRoleName,
  resolveSwarmTargetMemberFromHierarchy,
  setHostFactsProvider
} from '../src/core/host-facts.mjs';

const SAMPLE_AGENT_NAMES = [
  '',
  '   ',
  'coordinator',
  'monitor',
  'swarm-monitor',
  'monitor2',
  'monitor-2',
  'swarm_monitor_1',
  'Monitor',
  '  Swarm_Monitor_7  ',
  'narrator',
  'swarm-narrator-3',
  'reviewer',
  'REVIEWER',
  'auditor',
  'audit1',
  'audit-2',
  'review-core',
  'review',
  'review-ui-page',
  'review_impl',
  'preview-panel',
  'review-fixer',
  'fixer',
  'fix-core',
  'fixer-2',
  'builder',
  'helper',
  'research',
  'browser',
  'self',
  'image-generator'
];

const SAMPLE_PAYLOADS = [
  null,
  undefined,
  {},
  { isAutomation: true },
  { isScheduledAutomation: true },
  { isAutomation: 'true' },
  { source: 'automation' },
  { source: 'foo-automation-bar' },
  { source: 'automationX' },
  { source: 'xautomation' },
  { source: 'manual' },
  { conversationSource: 'scheduled' },
  { triggerSource: 'cron' },
  { origin: 'schedule' },
  { tags: ['automation'] },
  { tags: ['x', 'schedule'] },
  { tags: [' scheduled-automation '] },
  { tags: [] },
  { tags: 'automation' },
  { metadata: { tags: ['cron'] } },
  { annotations: { tags: ['scheduled-automation'] } },
  { tags: ['not-automation'], source: 'scheduled' },
  { metadata: { tags: ['nope'] }, annotations: { tags: ['narrator'] } }
];

const SAMPLE_MEMBER_NAMES = ['', 'coordinator', 'worker-a', 'WORKER-A', 'worker-b', 'worker-c', 'monitor'];

test('纯判定常量与函数与数据库访问层导出行为逐项一致', () => {
  // 常量是同一份对象而非副本，保证两处判定不会漂移
  assert.equal(agDb.BUILTIN_SUBAGENT_NAMES, BUILTIN_SUBAGENT_NAMES);
  assert.equal(agDb.MONITOR_NAME_REGEX, MONITOR_NAME_REGEX);

  for (const name of SAMPLE_AGENT_NAMES) {
    const clean = String(name || '').trim();
    assert.equal(agDb.isSwarmSystemRoleName(name), isSwarmSystemRoleName(name), `isSwarmSystemRoleName(${JSON.stringify(name)})`);
    assert.equal(agDb.isReviewWorkerName(name), isReviewWorkerName(name), `isReviewWorkerName(${JSON.stringify(name)})`);
    assert.equal(agDb.MONITOR_NAME_REGEX.test(clean), MONITOR_NAME_REGEX.test(clean), `MONITOR_NAME_REGEX(${JSON.stringify(name)})`);
    assert.equal(
      agDb.BUILTIN_SUBAGENT_NAMES.has(clean.toLowerCase()),
      BUILTIN_SUBAGENT_NAMES.has(clean.toLowerCase()),
      `BUILTIN_SUBAGENT_NAMES(${JSON.stringify(name)})`
    );
  }

  for (const payload of SAMPLE_PAYLOADS) {
    assert.equal(
      agDb.isAutomationHookPayload(payload),
      isAutomationHookPayload(payload),
      `isAutomationHookPayload(${JSON.stringify(payload)})`
    );
  }

  const sources = ['', 'automation', 'AUTOMATION', ' automation ', 'scheduled', 'schedule', 'cron', 'manual', 'foo-automation', 'automationX', 'xautomation', null, undefined];
  for (const raw of sources) {
    assert.equal(agDb.isAutomationSourceString(raw), isAutomationSourceString(raw), `isAutomationSourceString(${JSON.stringify(raw)})`);
  }

  const tagSets = [[], ['automation'], ['nope'], ['cron', 'x'], 'automation', null, undefined];
  for (const tags of tagSets) {
    assert.equal(agDb.hasAutomationTag(tags), hasAutomationTag(tags), `hasAutomationTag(${JSON.stringify(tags)})`);
  }
});

test('目标成员解析复用同一实现：包装结果与数据库访问层导出一致', () => {
  // 用独立临时目录作为 Antigravity 数据根，保证走「库不存在」的兜底层级，不读写本机真实数据
  const tempAppDataDir = mkdtempSync(join(tmpdir(), 'tg-host-facts-'));
  // 库不存在时数据库访问层返回空层级，可与本层的空层级默认逐项对照
  const emptyHierarchy = emptyHostHierarchy('caller');
  try {
    for (const name of SAMPLE_MEMBER_NAMES) {
      assert.deepEqual(
        agDb.resolveSwarmTargetMember('caller', name, { appDataDir: tempAppDataDir }),
        resolveSwarmTargetMemberFromHierarchy('caller', name, emptyHierarchy),
        `resolveSwarmTargetMember(${JSON.stringify(name)})`
      );
    }
  } finally {
    rmSync(tempAppDataDir, { recursive: true, force: true });
  }

  // 命中存活 worker 与显式指名自身的行为保持不变
  const hierarchy = {
    self: { conversationId: 'caller', agentName: 'worker-a', isChild: true },
    activeSwarmWorkers: [
      { conversationId: 'w1', agentName: 'worker-a', killed: false },
      { conversationId: 'w2', agentName: 'worker-b', killed: true },
      { conversationId: 'w3', agentName: 'monitor', killed: false }
    ]
  };
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', '', hierarchy), {
    conversationId: 'caller', agentName: 'worker-a', isSelf: true
  });
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'coordinator', hierarchy), {
    conversationId: 'caller', agentName: 'worker-a', isSelf: true
  });
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'WORKER-A', hierarchy), {
    conversationId: 'caller', agentName: 'worker-a', isSelf: true
  });
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'worker-b', hierarchy), {
    conversationId: null, agentName: 'worker-b', isSelf: false
  });
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'monitor', hierarchy), {
    conversationId: 'w3', agentName: 'monitor', isSelf: false
  });
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'worker-c', hierarchy), {
    conversationId: null, agentName: 'worker-c', isSelf: false
  });
  // 层级缺失时不得抛异常
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'worker-a', null), {
    conversationId: null, agentName: 'worker-a', isSelf: false
  });
  assert.deepEqual(resolveSwarmTargetMemberFromHierarchy('caller', 'worker-a', undefined), {
    conversationId: null, agentName: 'worker-a', isSelf: false
  });
});

test('未注册提供者时 7 个包装返回安全默认且不抛异常', () => {
  const restore = setHostFactsProvider(null);
  try {
    assert.equal(getHostFactsProvider(), null);

    assert.equal(hostHierarchy('c1'), null);
    assert.equal(hostHierarchy('c1', { appDataDir: 'x' }), null);
    assert.deepEqual(hostSwarmChildren('c1'), {
      allWorkers: [],
      runningNonMonitorWorkers: [],
      hasNonMonitorWorker: false,
      hasReviewForLatestBatch: false,
      latestNonMonitorId: ''
    });
    assert.equal(hostQuotaSamples({ dataDir: 'x' }), null);
    assert.equal(hostLatestGeneration('c1', { appDataDir: 'x' }), null);
    assert.equal(hostRoot(), '');
    assert.equal(hostRoot('appDataDir'), '');
    assert.equal(hostHasRunning({ now: Date.now() }), false);
    assert.deepEqual(hostConversationSummaries({ limit: 1 }), []);

    // 安全默认必须可直接参与上层判定，绝不能把 undefined 漏给调用方
    assert.equal(emptyHostHierarchy('c1').self.isChild, false);
    assert.equal(emptyHostHierarchy('c1').self.kind, 'root');
    assert.equal(emptyHostSwarmChildren().hasReviewForLatestBatch, false);
    assert.equal(emptyHostQuota().available, false);
    assert.equal(emptyHostQuota().fiveHour, null);
    assert.equal(emptyHostQuota().byok.active, false);

    // 提供者抛异常时同样走安全默认，绝不把异常抛给钩子主流程
    const dispose = setHostFactsProvider({
      getHierarchy: () => { throw new Error('getHierarchy 故障'); },
      getSwarmChildren: () => { throw new Error('getSwarmChildren 故障'); },
      readQuotaSamples: () => { throw new Error('readQuotaSamples 故障'); },
      readLatestGeneration: () => { throw new Error('readLatestGeneration 故障'); },
      getHostRoot: () => { throw new Error('getHostRoot 故障'); },
      hasRunningConversations: () => { throw new Error('hasRunningConversations 故障'); },
      readConversationSummaries: () => { throw new Error('readConversationSummaries 故障'); }
    });
    try {
      assert.equal(hostHierarchy('c1'), null);
      assert.deepEqual(hostSwarmChildren('c1').allWorkers, []);
      assert.equal(hostQuotaSamples({}), null);
      assert.equal(hostLatestGeneration('c1'), null);
      assert.equal(hostRoot(), '');
      assert.equal(hostHasRunning({}), false);
      assert.deepEqual(hostConversationSummaries({}), []);
    } finally {
      dispose();
    }
  } finally {
    restore();
  }
});

test('提供者注册、包装透传与 disposer 幂等', () => {
  const restoreAg = setHostFactsProvider(null);
  const providerA = {
    getHierarchy: (conversationId, opts) => ({ self: { conversationId, isChild: Boolean(opts?.child) } }),
    getSwarmChildren: () => ({
      allWorkers: [{ conversationId: 'w9' }],
      runningNonMonitorWorkers: [],
      hasNonMonitorWorker: true,
      hasReviewForLatestBatch: false,
      latestNonMonitorId: 'w9'
    }),
    readQuotaSamples: (opts) => ({ available: true, path: String(opts?.path || '') }),
    readLatestGeneration: (conversationId, opts) => ({ conversationId, ctxTokens: Number(opts?.tokens || 0) }),
    getHostRoot: (opts) => String(opts || ''),
    hasRunningConversations: () => true,
    readConversationSummaries: () => [{ conversationId: 'c1' }]
  };
  const providerB = { getHostRoot: () => '/b' };

  try {
    // 1) 单层注册、透传与释放
    const disposeA = setHostFactsProvider(providerA);
    assert.equal(getHostFactsProvider(), providerA);
    assert.deepEqual(hostHierarchy('c1', { child: true }).self, { conversationId: 'c1', isChild: true });
    assert.equal(hostSwarmChildren('c1').latestNonMonitorId, 'w9');
    assert.deepEqual(hostQuotaSamples({ path: 'quota.json' }), { available: true, path: 'quota.json' });
    assert.equal(hostLatestGeneration('c1', { tokens: 1200 }).ctxTokens, 1200);
    assert.equal(hostRoot('/root'), '/root');
    assert.equal(hostRoot(), '');
    assert.equal(hostHasRunning({}), true);
    assert.deepEqual(hostConversationSummaries({ limit: 1 }), [{ conversationId: 'c1' }]);
    disposeA();
    assert.equal(getHostFactsProvider(), null);
    assert.equal(hostRoot(), '');

    // 2) 嵌套注册：释放内层回退到外层，disposer 重复调用幂等
    const disposeOuter = setHostFactsProvider(providerA);
    const disposeInner = setHostFactsProvider(providerB);
    assert.equal(hostRoot('/x'), '/b');
    // 未实现的方法按安全默认处理
    assert.equal(hostHierarchy('c1'), null);
    assert.deepEqual(hostSwarmChildren('c1').allWorkers, []);
    assert.equal(hostQuotaSamples({}), null);
    assert.equal(hostLatestGeneration('c1'), null);
    assert.equal(hostHasRunning({}), false);
    assert.deepEqual(hostConversationSummaries({}), []);
    disposeInner();
    disposeInner();
    assert.equal(getHostFactsProvider(), providerA);
    assert.equal(hostRoot('/x'), '/x');

    // 内层未释放前，外层 disposer 不回退，避免清掉更新的一层
    const disposeInner2 = setHostFactsProvider(providerB);
    disposeOuter();
    assert.equal(getHostFactsProvider(), providerB);
    disposeInner2();
    assert.equal(getHostFactsProvider(), providerA);

    // 3) 重复注册同一提供者后依次释放，状态保持可预期
    const disposeA1 = setHostFactsProvider(providerA);
    const disposeA2 = setHostFactsProvider(providerA);
    disposeA1();
    assert.equal(getHostFactsProvider(), providerA);
    disposeA2();
    assert.equal(getHostFactsProvider(), providerA);

    // 4) 显式清空
    setHostFactsProvider(null);
    assert.equal(getHostFactsProvider(), null);
    assert.equal(hostHasRunning({}), false);
  } finally {
    restoreAg();
  }
});

async function bundleInputs(entryRelativePath) {
  const entry = fileURLToPath(new URL(entryRelativePath, import.meta.url));
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'bundle',
    external: ['node:*'],
    write: false,
    metafile: true,
    logLevel: 'silent'
  });
  return Object.keys(result.metafile.inputs).map((p) => p.replace(/\\/g, '/'));
}

function assertNoAntigravityDb(inputs, label) {
  const hit = inputs.filter((p) => p === 'src/core/antigravity-db.mjs' || p.endsWith('/src/core/antigravity-db.mjs'));
  assert.deepEqual(hit, [], `${label}打包结果仍包含 Antigravity 数据库访问层：${hit.join(', ')}`);
  assert.ok(
    inputs.some((p) => p === 'src/core/host-facts.mjs' || p.endsWith('/src/core/host-facts.mjs')),
    `${label}打包结果应包含宿主事实层`
  );
}

test('依赖隔离：守卫模块入口不再打包 Antigravity 数据库访问层', async () => {
  const inputs = await bundleInputs('../src/modules/quota-guard/index.mjs');
  assertNoAntigravityDb(inputs, '守卫模块入口');
});

test('依赖隔离：记忆工具入口不再打包 Antigravity 数据库访问层', async () => {
  const inputs = await bundleInputs('../src/operations/memory-tools.mjs');
  assertNoAntigravityDb(inputs, '记忆工具入口');
});

test('AG 回归：blueprint-cli 入口自带宿主事实注册，不依赖旧静态依赖链', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const probe = [
    `await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'src/cli/blueprint-cli.mjs')).href)});`,
    `const hf = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'src/core/host-facts.mjs')).href)});`,
    'process.stdout.write(JSON.stringify({ provider: Boolean(hf.getHostFactsProvider()), root: hf.hostRoot() }));'
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 30000
  });
  const value = JSON.parse(out.trim());
  assert.equal(value.provider, true, 'blueprint-cli 必须注册 AG 宿主事实提供者');
  assert.ok(value.root && value.root.length > 0, 'hostRoot 应为 AG 数据根而不是空串');
});
