import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cloneDefaults } from '../src/core/settings.mjs';
import { buildCapabilitiesSnapshot, buildServicesSnapshot } from '../src/core/runtime-overview.mjs';
import { startQuotaSampler } from '../src/core/quota-sampler.mjs';
import { startCacheMonitor } from '../src/core/cache-monitor.mjs';
import { startContextLedgerMonitor } from '../src/core/context-ledger.mjs';
import { startPricingSync } from '../src/core/pricing-store.mjs';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('runtime-overview: buildServicesSnapshot 准确聚合 5 项后台常驻任务健康态与异常分级', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-rt-overview-'));
  try {
    const settings = cloneDefaults();
    settings.modules.insights.enabled = false;
    const now = Date.now();
    const snap = buildServicesSnapshot({
      startedAt: now - 30_000,
      pid: 9876,
      version: '0.8.3',
      dataDir,
      settings,
      cdpStatus: { connected: true, attachedWindows: 2, everConnected: true, lastError: '', portFile: '' },
      runningCount: 3,
      updateState: { status: 'available', currentVersion: '0.8.3', latestVersion: '0.9.0', canInstall: true, lastCheckedAt: now - 5000 },
      workers: {
        quotaSampler: {
          getStatus: () => ({
            id: 'quotaSampler',
            enabled: true,
            running: false,
            stopped: false,
            intervalMs: 60_000,
            lastRunAt: now - 2000,
            lastOkAt: now - 2000,
            lastError: '',
            lastSummary: '5h 85.0% / 周 92.0%'
          })
        },
        cacheMonitor: {
          getStatus: () => ({
            id: 'cacheMonitor',
            enabled: true,
            running: false,
            stopped: false,
            intervalMs: 45_000,
            lastRunAt: now - 1000,
            lastOkAt: 0,
            lastError: 'sqlite_busy',
            lastSummary: '扫描未完成：sqlite_busy'
          })
        },
        contextLedgerMonitor: {
          getStatus: () => ({
            id: 'contextLedger',
            enabled: false,
            running: false,
            stopped: false,
            intervalMs: 60_000,
            lastRunAt: 0,
            lastOkAt: 0,
            lastError: '',
            lastSummary: '等待首次扫描'
          })
        },
        pricingSync: {
          getStatus: () => ({
            id: 'pricingSync',
            enabled: true,
            running: true,
            stopped: false,
            intervalMs: 86_400_000,
            lastRunAt: now - 10_000,
            lastOkAt: now - 10_000,
            lastError: '',
            lastSummary: '实时同步 10 项官方费率'
          })
        }
      },
      now
    });

    assert.equal(snap.overallStatus, 'warn', '存在子任务错误时整体状态应降级为 warn');
    assert.equal(snap.sidecar.pid, 9876);
    assert.equal(snap.sidecar.uptimeMs, 30_000);
    assert.equal(snap.sidecar.runningServersCount, 3);
    assert.equal(snap.tasks.length, 5);

    const byId = Object.fromEntries(snap.tasks.map((t) => [t.id, t]));
    assert.equal(byId.quotaSampler.status, 'ok');
    assert.equal(byId.quotaSampler.summary, '5h 85.0% / 周 92.0%');
    assert.equal(byId.cacheMonitor.status, 'error');
    assert.equal(byId.cacheMonitor.error, 'sqlite_busy');
    assert.equal(byId.contextLedger.status, 'disabled');
    assert.equal(byId.pricingSync.status, 'running');
    assert.equal(byId.autoUpdate.status, 'ok');
    assert.ok(byId.autoUpdate.summary.includes('v0.9.0'));

    // Major-2 回归：autoUpdate 进行中态(downloading)与异常态(invalid-config / unsupported-release)映射
    const snapDownloading = buildServicesSnapshot({
      startedAt: now - 10_000,
      pid: 9876,
      version: '0.8.3',
      dataDir,
      settings: cloneDefaults(),
      cdpStatus: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
      updateState: { status: 'downloading', currentVersion: '0.8.3', lastCheckedAt: now },
      now
    });
    assert.equal(snapDownloading.tasks.find((t) => t.id === 'autoUpdate').status, 'running');
    assert.equal(snapDownloading.overallStatus, 'ok');

    const snapInvalidCfg = buildServicesSnapshot({
      startedAt: now - 10_000,
      pid: 9876,
      version: '0.8.3',
      dataDir,
      settings: cloneDefaults(),
      cdpStatus: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
      updateState: { status: 'invalid-config', currentVersion: '0.8.3', error: '仓库名非法', lastCheckedAt: now },
      now
    });
    const invalidUpd = snapInvalidCfg.tasks.find((t) => t.id === 'autoUpdate');
    assert.equal(invalidUpd.status, 'error');
    assert.equal(invalidUpd.error, '仓库名非法');
    assert.equal(snapInvalidCfg.overallStatus, 'warn');

    const snapUnsupported = buildServicesSnapshot({
      startedAt: now - 10_000,
      pid: 9876,
      version: '0.8.3',
      dataDir,
      settings: cloneDefaults(),
      cdpStatus: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
      updateState: { status: 'unsupported-release', currentVersion: '0.8.3', lastCheckedAt: now },
      now
    });
    const unsupUpd = snapUnsupported.tasks.find((t) => t.id === 'autoUpdate');
    assert.equal(unsupUpd.status, 'error');
    assert.ok(unsupUpd.error.length > 0);
    assert.equal(snapUnsupported.overallStatus, 'warn');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('runtime-overview: buildCapabilitiesSnapshot 读取真实插件规则、技能、Hooks、MCP 与实时配表', () => {
  const settings = cloneDefaults();
  const cap = buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings });

  assert.ok(cap.injectedPromptPreview.includes('天工实时配置表'));
  assert.equal(cap.roles.length, 7);
  assert.equal(cap.hooks.length, 3);
  assert.deepEqual(cap.hooks.map((h) => h.event), ['PreToolUse', 'PreInvocation', 'Stop']);
  assert.ok(cap.hooks.every((h) => h.configured && h.active));
  assert.equal(cap.mcp.configured, true);
  assert.equal(cap.mcp.active, true);
  assert.equal(cap.mcp.tools.length, 5);
  assert.equal(cap.rules.exists, true);
  assert.ok(cap.rules.bytes > 200);
  assert.ok(cap.rules.headings.length >= 2);
  assert.ok(cap.skills.some((s) => s.id === 'handoff' && s.description.length > 10));
  assert.ok(cap.skills.some((s) => s.id === 'flow-image' && s.description.length > 10));
  assert.ok(cap.skills.some((s) => s.id === 'pause' && s.description.length > 10));
  assert.ok(cap.skills.some((s) => s.id === 'resume' && s.description.length > 10));
  assert.ok(cap.skills.some((s) => s.id === 'relay' && s.description.length > 10));
  assert.ok(cap.skills.some((s) => s.id === 'ui-craft' && s.description.length > 10));
  assert.deepEqual(cap.guardSummary.uiCraft, {
    enabled: true,
    autoInjectEnabled: true,
    staticAuditEnabled: true,
    mode: 'default'
  });

  const uiAuditOnly = cloneDefaults();
  uiAuditOnly.modules.quotaGuard.uiCraft.autoInjectEnabled = false;
  assert.deepEqual(buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: uiAuditOnly }).guardSummary.uiCraft, {
    enabled: true,
    autoInjectEnabled: false,
    staticAuditEnabled: true,
    mode: 'audit_only'
  });

  const uiInjectOnly = cloneDefaults();
  uiInjectOnly.modules.quotaGuard.uiCraft.staticAuditEnabled = false;
  assert.deepEqual(buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: uiInjectOnly }).guardSummary.uiCraft, {
    enabled: true,
    autoInjectEnabled: true,
    staticAuditEnabled: false,
    mode: 'inject_only'
  });

  const uiOff = cloneDefaults();
  uiOff.modules.quotaGuard.uiCraft.enabled = false;
  assert.deepEqual(buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: uiOff }).guardSummary.uiCraft, {
    enabled: false,
    autoInjectEnabled: false,
    staticAuditEnabled: false,
    mode: 'off'
  });

  // Minor-4 回归：仅关 stopGateRequireReview 时 Stop 因实机验证与阶段接力仍生效；全关后仅 Stop Hook 为非生效态
  const reviewOnlyOff = cloneDefaults();
  reviewOnlyOff.modules.quotaGuard.swarmWorkflow.stopGateRequireReview = false;
  assert.equal(
    buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: reviewOnlyOff }).hooks.find((h) => h.event === 'Stop').active,
    true
  );

  const reviewAndRelayOff = cloneDefaults();
  reviewAndRelayOff.modules.quotaGuard.swarmWorkflow.stopGateRequireReview = false;
  reviewAndRelayOff.modules.quotaGuard.sessionRelay.enabled = false;
  assert.equal(
    buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: reviewAndRelayOff }).hooks.find((h) => h.event === 'Stop').active,
    true
  );

  const onlyLegacyThreeOff = cloneDefaults();
  onlyLegacyThreeOff.modules.quotaGuard.swarmWorkflow.stopGateRequireReview = false;
  onlyLegacyThreeOff.modules.quotaGuard.liveVerification.stopGateEnabled = false;
  onlyLegacyThreeOff.modules.quotaGuard.sessionRelay.enabled = false;
  assert.equal(
    buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: onlyLegacyThreeOff }).hooks.find((h) => h.event === 'Stop').active,
    true,
    '保留 requireBlueprintGate 或 dailyReview.stopGateEnabled 时 Stop 仍须显示激活'
  );

  const stopOffSettings = cloneDefaults();
  stopOffSettings.modules.quotaGuard.swarmWorkflow.requireBlueprintGate = false;
  stopOffSettings.modules.quotaGuard.swarmWorkflow.stopGateRequireReview = false;
  stopOffSettings.modules.quotaGuard.dailyReview.stopGateEnabled = false;
  stopOffSettings.modules.quotaGuard.liveVerification.stopGateEnabled = false;
  stopOffSettings.modules.quotaGuard.sessionRelay.enabled = false;
  const stopOffCap = buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: stopOffSettings });
  const stopHook = stopOffCap.hooks.find((h) => h.event === 'Stop');
  assert.equal(stopHook.active, false);
  assert.ok(stopOffCap.hooks.filter((h) => h.event !== 'Stop').every((h) => h.active));

  // 关闭总开关与 MCP 工具开关后，状态应精确反映停用，且缺目录 Fail-Open
  settings.enabled = false;
  settings.modules.devServers.agentToolsEnabled = false;
  const offCap = buildCapabilitiesSnapshot({ pluginRoot: join(ROOT_DIR, 'non-existent-plugin-root'), settings });
  assert.ok(offCap.injectedPromptPreview.includes('已关闭'));
  assert.ok(offCap.hooks.every((h) => !h.active));
  assert.equal(offCap.mcp.active, false);
  assert.equal(offCap.rules.exists, false);
  assert.deepEqual(offCap.skills, []);
  assert.deepEqual(offCap.guardSummary.uiCraft, {
    enabled: false,
    autoInjectEnabled: false,
    staticAuditEnabled: false,
    mode: 'off'
  });

  // 验证超长规则文档预览截断保护
  const fakePluginRoot = mkdtempSync(join(tmpdir(), 'tg-cap-trunc-'));
  try {
    mkdirSync(join(fakePluginRoot, 'rules'), { recursive: true });
    writeFileSync(join(fakePluginRoot, 'rules', 'AGENTS.md'), `# 标题\n${'A'.repeat(60_000)}`, 'utf8');
    const truncCap = buildCapabilitiesSnapshot({ pluginRoot: fakePluginRoot, settings: cloneDefaults() });
    assert.equal(truncCap.rules.truncated, true);
    assert.ok(truncCap.rules.content.includes('内容已截断'));
  } finally {
    rmSync(fakePluginRoot, { recursive: true, force: true });
  }
});

test('后台 4 个常驻子任务均暴露 getStatus() 且能准确反映生命周期', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-worker-status-'));
  const appDataDir = mkdtempSync(join(tmpdir(), 'tg-worker-app-'));
  const settings = cloneDefaults();

  const quota = startQuotaSampler({
    dataDir,
    appDataDir,
    getSettings: () => settings,
    initialDelayMs: 60_000,
    pollIntervalMs: 60_000
  });
  const cache = startCacheMonitor({
    dataDir,
    appDataDir,
    getSettings: () => settings,
    initialDelayMs: 60_000,
    pollIntervalMs: 45_000
  });
  const ledger = startContextLedgerMonitor({
    dataDir,
    appDataDir,
    getSettings: () => settings,
    initialDelayMs: 60_000,
    intervalMs: 60_000
  });
  const pricing = startPricingSync({
    dataDir,
    initialDelayMs: 60_000,
    pollIntervalMs: 86_400_000,
    fetcher: async () => ({ ok: false, status: 503, text: async () => '' })
  });

  try {
    assert.equal(quota.getStatus().id, 'quotaSampler');
    assert.equal(quota.getStatus().stopped, false);
    assert.equal(cache.getStatus().id, 'cacheMonitor');
    assert.equal(ledger.getStatus().id, 'contextLedger');
    assert.equal(pricing.getStatus().id, 'pricingSync');

    await cache.scanNow({ force: true });
    assert.ok(cache.getStatus().lastRunAt > 0);
    await ledger.triggerNow({ force: true });
    assert.ok(ledger.getStatus().lastRunAt > 0);
    await pricing.syncNow({ force: true });
    assert.ok(pricing.getStatus().lastRunAt > 0);
    assert.ok(pricing.getStatus().lastError.length > 0);
  } finally {
    quota.stop();
    cache.stop();
    ledger.stop();
    pricing.stop();
    assert.equal(quota.getStatus().stopped, true);
    assert.equal(cache.getStatus().stopped, true);
    assert.equal(ledger.getStatus().stopped, true);
    assert.equal(pricing.getStatus().stopped, true);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appDataDir, { recursive: true, force: true });
  }
});
