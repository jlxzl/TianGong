/**
 * 天工（TianGong）Native Bridge Sidecar 主入口（零第三方依赖）
 * - 统一托管跨工作区开发服务器进程树、CDP 会话概览面板桥接与本地环回控制面
 * - 写入 ${PLUGIN_DATA}/runtime/<pid>-<uuid>.json（0600 权限）并清理失效 PID 残留记录
 * - 监听 settings.json mtimeMs（2s 轮询）与 /settings/reload 实时同步挂载开关
 * - 优雅处理 SIGINT/SIGTERM，按 stopOnHostExit 策略安全回收托管子进程树
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from '../core/atomic-fs.mjs';
import { readConversationSummaries, readQuotaHistory } from '../core/antigravity-db.mjs';
import {
  DEFAULT_ANCHOR_THROTTLE_MS,
  auditMemoryAnchors,
  formatDeterministicMiningSummary,
  runDeterministicMining
} from '../core/evolution-engine.mjs';
import {
  checkExclusiveLockSkip,
  consumeMemoryFeedbackSignals,
  getEvolutionSummary,
  getMemoryIndexPath,
  mergePendingSignalsFile,
  pruneEvolutionStore,
  readMemoryIndex,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  upsertProjectMemory
} from '../core/evolution-store.mjs';
import { collectFrictionSignalsOnce } from '../core/friction-collector.mjs';
import { parseWorkspaceUri } from '../core/insights-contract.mjs';
import { syncLegacyMemoriesForWorkspace } from '../core/legacy-memory-bridge.mjs';
import { evaluateLightModeSuggestion, resolveEffectivePolicy } from '../core/project-policy.mjs';
import { migrateLegacyQuotaStoreIfNeeded } from '../core/quota-store.mjs';
import { hydrateRuntimePricing, refreshPricingCache, startPricingSync } from '../core/pricing-store.mjs';
import { createReminderEngine } from '../core/reminder-engine.mjs';
import { getPluginDataDir, getSettingsPath, loadSettings } from '../core/settings.mjs';
import { getUpdateStatePath, readInstalledVersion, reconcileReleaseNotesState } from '../core/updater.mjs';
import { getRuntimeDir, pruneStaleRuntimeRecords } from '../core/sidecar-client.mjs';
import { startQuotaSampler } from '../core/quota-sampler.mjs';
import { startCacheMonitor } from '../core/cache-monitor.mjs';
import { startContextLedgerMonitor } from '../core/context-ledger.mjs';
import { scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { startSessionSearchIndexer } from '../core/session-search-fts.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../core/workspace-key.mjs';
import { createServerSupervisor } from '../modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from './cdp-bridge.mjs';
import { createControlServer } from './control-server.mjs';

const SIDECAR_ID = 'tiangong-bridge';
const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.22.2';
const DEFAULT_SETTINGS_POLL_MS = 2000;
const DEFAULT_EVOLUTION_MERGE_INTERVAL_MS = 60 * 1000;
const DEFAULT_EVOLUTION_COLLECT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_EVOLUTION_PRUNE_INTERVAL_MS = 24 * 3600 * 1000;
const DEFAULT_EVOLUTION_BRIDGE_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_EVOLUTION_WORKSPACE_THROTTLE_MS = 30 * 1000;
const DEFAULT_EVOLUTION_INITIAL_DELAY_MS = 25;
const MAX_OBSERVED_WORKSPACES = 32;
const MAX_SCAN_JSON_BYTES = 512 * 1024;
const MAX_LEDGER_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_STATE_FILES_SCAN = 60;
const OBSERVED_WORKSPACE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

// 模块级演进维护防重入锁表（按数据目录隔离串行）
const evolutionMaintenanceLocks = new Map();

function readFileFingerprint(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function isOverviewPanelEnabled(settings) {
  return Boolean(
    settings?.enabled &&
    settings?.modules?.devServers?.enabled &&
    settings?.modules?.devServers?.overviewPanelEnabled
  );
}

function resolvePositiveMs(rawVal, fallbackMs, minMs = 10) {
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return Math.max(minMs, Math.trunc(n));
}

function resolveNonNegativeMs(rawVal, fallbackMs) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallbackMs;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0) return fallbackMs;
  return Math.trunc(n);
}

function isRemoteWorkspaceUri(raw) {
  return typeof raw === 'string' && /^(?:vscode-remote|ssh):\/\//i.test(raw.trim());
}

function decodeWorkspaceCandidate(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || isRemoteWorkspaceUri(trimmed)) return '';
  if (/^file:\/\//i.test(trimmed)) {
    return parseWorkspaceUri(trimmed).path || '';
  }
  return trimmed;
}

function readBoundedJsonFile(filePath, maxBytes = MAX_SCAN_JSON_BYTES) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isEvolutionEnabledFromSettings(settings) {
  return Boolean(
    settings?.enabled !== false &&
    settings?.modules?.quotaGuard?.enabled !== false &&
    settings?.modules?.quotaGuard?.evolution?.enabled !== false
  );
}

function isFrictionCollectionEnabledFromSettings(settings) {
  return Boolean(settings?.modules?.quotaGuard?.evolution?.frictionCollectionEnabled !== false);
}

/**
 * 创建演进与跨端记忆后台维护器（全链路 Fail-Open、模块级/实例级防重入、可安全启停）
 */
function createEvolutionMaintainer({
  dataDir,
  appDataDir,
  claudeProjectsDir,
  workspaceRoots: initialWorkspaceRoots,
  workspaceRoot: initialWorkspaceRoot,
  getSettings,
  supervisor,
  onUpdated,
  mergeIntervalMs,
  collectIntervalMs,
  pruneIntervalMs,
  bridgeIntervalMs,
  miningIntervalMs,
  anchorThrottleMs,
  workspaceThrottleMs,
  initialDelayMs
} = {}) {
  const safeMergeIntervalMs = resolvePositiveMs(mergeIntervalMs, DEFAULT_EVOLUTION_MERGE_INTERVAL_MS);
  const safeCollectIntervalMs = resolvePositiveMs(collectIntervalMs, DEFAULT_EVOLUTION_COLLECT_INTERVAL_MS);
  const safePruneIntervalMs = resolvePositiveMs(pruneIntervalMs, DEFAULT_EVOLUTION_PRUNE_INTERVAL_MS);
  const safeBridgeIntervalMs = resolvePositiveMs(bridgeIntervalMs, DEFAULT_EVOLUTION_BRIDGE_INTERVAL_MS);
  const safeAnchorThrottleMs = resolvePositiveMs(anchorThrottleMs, DEFAULT_ANCHOR_THROTTLE_MS);
  const safeWorkspaceThrottleMs = resolvePositiveMs(
    workspaceThrottleMs,
    Math.min(DEFAULT_EVOLUTION_WORKSPACE_THROTTLE_MS, safeBridgeIntervalMs)
  );
  const safeInitialDelayMs = resolveNonNegativeMs(initialDelayMs, DEFAULT_EVOLUTION_INITIAL_DELAY_MS);
  const lockKey = resolve(dataDir);

  let started = false;
  let stopped = false;
  let inFlight = null;
  let initialTimer = null;
  let mergeTimer = null;
  let bridgeTimer = null;
  let workspaceTriggerTimer = null;

  let lastRunAt = 0;
  let lastOkAt = 0;
  let lastMergeAt = 0;
  let lastCollectAt = 0;
  let lastMiningAt = 0;
  let lastAnchorAuditAt = 0;
  let lastPruneAt = 0;
  let lastBridgeAt = 0;
  let lastError = '';
  let lastSummary = '等待首次演进维护';

  let lastLedgerFingerprint = '0:0';
  let cachedLedgerRoots = [];

  const observedWorkspaces = new Map();
  const observedWorkspaceLastSeen = new Map();
  const bridgedAtStartupSet = new Set();
  const lastStackTagsByHash = new Map();
  const lastBridgeByHash = new Map();
  const lastBridgeWallByHash = new Map();
  const lightModeSuggestions = new Map();
  const pendingWorkspaceTargets = new Set();

  function safeGetSettings() {
    if (typeof getSettings !== 'function') return loadSettings({ dataDir });
    try {
      return getSettings() || loadSettings({ dataDir });
    } catch {
      return loadSettings({ dataDir });
    }
  }

  function emitUpdated(meta) {
    if (typeof onUpdated !== 'function') return;
    try {
      const ret = onUpdated(meta);
      if (ret && typeof ret.catch === 'function') {
        ret.catch(() => {});
      }
    } catch {
      // Fail-Open：演进后台广播异常不影响维护主流程
    }
  }

  function tryRegisterWorkspace(
    rawCandidate,
    targetList = null,
    seenHashes = null,
    { observedAt = 0, preserveExistingTimestamp = false, allowNew = true } = {}
  ) {
    const decoded = decodeWorkspaceCandidate(rawCandidate);
    if (!decoded) return null;
    try {
      const normRoot = normalizeWorkspaceRoot(decoded, { collapseWorktree: true, requireExists: true });
      const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
      if (!allowNew && !observedWorkspaces.has(wsHash)) return null;
      observedWorkspaces.set(wsHash, normRoot);
      const prevTs = observedWorkspaceLastSeen.get(wsHash) || 0;
      const safeObservedAt = Number.isFinite(Number(observedAt)) && Number(observedAt) > 0
        ? Number(observedAt)
        : 0;
      let nextTs = prevTs;
      if (!preserveExistingTimestamp || prevTs <= 0) {
        nextTs = Math.max(prevTs, safeObservedAt);
        if (nextTs > 0) {
          observedWorkspaceLastSeen.set(wsHash, nextTs);
        }
      }
      if (targetList && seenHashes) {
        if (!seenHashes.has(wsHash)) {
          if (!allowNew) return null;
          seenHashes.add(wsHash);
          targetList.push({ wsHash, wsRoot: normRoot, lastObservedMs: nextTs });
        } else {
          const existingItem = targetList.find((item) => item.wsHash === wsHash);
          if (existingItem) {
            existingItem.lastObservedMs = nextTs;
          }
        }
      }
      return { wsHash, wsRoot: normRoot, lastObservedMs: nextTs };
    } catch {
      return null;
    }
  }

  function readLedgerWorkspaceCandidates() {
    const ledgerPath = join(dataDir, 'context-ledger.json');
    const fp = readFileFingerprint(ledgerPath);
    if (fp === '0:0') {
      lastLedgerFingerprint = fp;
      cachedLedgerRoots = [];
      return cachedLedgerRoots;
    }
    if (fp === lastLedgerFingerprint) {
      return cachedLedgerRoots;
    }
    lastLedgerFingerprint = fp;
    let ledgerMtimeMs = 0;
    try {
      ledgerMtimeMs = Number(statSync(ledgerPath).mtimeMs || 0);
    } catch {
      ledgerMtimeMs = 0;
    }
    const parsed = readBoundedJsonFile(ledgerPath, MAX_LEDGER_SCAN_BYTES);
    if (!parsed || !parsed.conversations || typeof parsed.conversations !== 'object') {
      cachedLedgerRoots = [];
      return cachedLedgerRoots;
    }
    const convs = Object.values(parsed.conversations)
      .filter((c) => c && typeof c === 'object')
      .sort((a, b) => Number(b.lastActiveMs || 0) - Number(a.lastActiveMs || 0));
    const roots = [];
    for (const conv of convs) {
      const raw = conv.workspacePath || conv.workspaceUri || '';
      const lastActiveMs = Number(conv.lastActiveMs || 0) || ledgerMtimeMs;
      if (raw) roots.push({ root: raw, lastActiveMs });
      if (roots.length >= MAX_OBSERVED_WORKSPACES * 2) break;
    }
    cachedLedgerRoots = roots;
    return cachedLedgerRoots;
  }

  function collectObservedWorkspaces(extraRoots = null, { onlyExplicit = false, now = Date.now() } = {}) {
    const out = [];
    const seen = new Set();
    const safeNow = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
    const pushCandidate = (raw, observedAt = 0, preserveExistingTimestamp = false) => {
      tryRegisterWorkspace(raw, out, seen, {
        observedAt,
        preserveExistingTimestamp,
        allowNew: out.length < MAX_OBSERVED_WORKSPACES
      });
    };

    if (Array.isArray(extraRoots)) {
      for (const r of extraRoots) pushCandidate(r, safeNow);
    } else if (typeof extraRoots === 'string') {
      pushCandidate(extraRoots, safeNow);
    }
    if (onlyExplicit) return out;

    if (Array.isArray(initialWorkspaceRoots)) {
      for (const r of initialWorkspaceRoots) pushCandidate(r, safeNow);
    }
    if (typeof initialWorkspaceRoot === 'string' && initialWorkspaceRoot) {
      pushCandidate(initialWorkspaceRoot, safeNow);
    }

    for (const [wsHash, knownRoot] of observedWorkspaces.entries()) {
      pushCandidate(knownRoot, observedWorkspaceLastSeen.get(wsHash) || 0, true);
    }

    try {
      const running = supervisor?.listAllRunning?.() || [];
      for (const srv of running) {
        if (srv?.workspaceRoot) pushCandidate(srv.workspaceRoot, safeNow);
      }
    } catch {
      // Fail-Open：忽略运行列表探测异常
    }

    const serversDir = join(dataDir, 'servers');
    try {
      if (existsSync(serversDir)) {
        const files = readdirSync(serversDir)
          .filter((name) => name.endsWith('.json') && !name.endsWith('.lock'))
          .slice(0, MAX_OBSERVED_WORKSPACES);
        for (const name of files) {
          const fullPath = join(serversDir, name);
          let mtimeMs = 0;
          try {
            mtimeMs = Number(statSync(fullPath).mtimeMs || 0);
          } catch {
            mtimeMs = 0;
          }
          const doc = readBoundedJsonFile(fullPath);
          if (doc?.workspaceRoot) pushCandidate(doc.workspaceRoot, mtimeMs);
        }
      }
    } catch {
      // Fail-Open：忽略 devServers 配置扫描异常
    }

    const stateDir = join(dataDir, 'state');
    try {
      if (existsSync(stateDir)) {
        const stateEntries = readdirSync(stateDir)
          .filter((name) => name.endsWith('.json') && !name.endsWith('.lock'))
          .map((name) => {
            const fullPath = join(stateDir, name);
            try {
              const st = statSync(fullPath);
              return { fullPath, mtimeMs: Number(st.mtimeMs || 0) };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, MAX_STATE_FILES_SCAN);
        for (const item of stateEntries) {
          const doc = readBoundedJsonFile(item.fullPath);
          if (!doc?.keys || typeof doc.keys !== 'object') continue;
          for (const val of Object.values(doc.keys)) {
            if (val && typeof val === 'object' && typeof val.workspaceRoot === 'string' && val.workspaceRoot) {
              pushCandidate(val.workspaceRoot, item.mtimeMs);
            }
          }
        }
      }
    } catch {
      // Fail-Open：忽略 state 扫描异常
    }

    for (const ledgerEntry of readLedgerWorkspaceCandidates()) {
      pushCandidate(ledgerEntry.root, ledgerEntry.lastActiveMs);
    }

    if (out.length < MAX_OBSERVED_WORKSPACES) {
      try {
        const summaries = readConversationSummaries({ appDataDir, limit: 30 });
        for (const sum of summaries) {
          const sumObservedMs = Number(sum?.lastModifiedMs || 0);
          if (Array.isArray(sum?.workspaces)) {
            for (const ws of sum.workspaces) {
              if (ws?.path) pushCandidate(ws.path, sumObservedMs);
            }
          }
          if (Array.isArray(sum?.workspaceUris)) {
            for (const uri of sum.workspaceUris) {
              pushCandidate(uri, sumObservedMs);
            }
          }
        }
      } catch {
        // Fail-Open：忽略宿主摘要库读取异常
      }
    }

    return out;
  }

  function resolveWorkspaceStackTags(wsHash, settings, now) {
    if (lastStackTagsByHash.has(wsHash)) {
      const cached = lastStackTagsByHash.get(wsHash);
      return cached ? cached.split('\u0000').filter(Boolean) : [];
    }
    const wsRoot = observedWorkspaces.get(wsHash);
    if (wsRoot) {
      try {
        const policy = resolveEffectivePolicy(settings, wsRoot, {
          dataDir,
          now,
          emitEvents: false
        });
        return Array.isArray(policy?.stackTags) ? policy.stackTags : [];
      } catch {
        return [];
      }
    }
    return null;
  }

  function resolveMiningIntervalMs(settings) {
    if (Number.isFinite(Number(miningIntervalMs)) && Number(miningIntervalMs) > 0) {
      return Math.max(10, Math.trunc(Number(miningIntervalMs)));
    }
    const rawHours = Number(settings?.modules?.quotaGuard?.evolution?.miningIntervalHours);
    const safeHours = Number.isFinite(rawHours) ? Math.min(24, Math.max(1, Math.round(rawHours))) : 6;
    return safeHours * 3600 * 1000;
  }

  function runAnchorAuditPass({
    now,
    settings,
    forceAnchorAudit = false,
    afterMining = false,
    targetWorkspaces = null,
    onlyExplicit = false
  } = {}) {
    if (stopped) {
      return { skipped: true, reason: 'stopped', anchorAudits: [] };
    }
    if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
      return { skipped: true, reason: 'exclusive_lock', anchorAudits: [] };
    }

    const targets = collectObservedWorkspaces(targetWorkspaces, { onlyExplicit, now });
    const anchorAudits = [];
    let anyAudited = false;
    for (const { wsHash, wsRoot, lastObservedMs } of targets) {
      if (stopped) break;
      if (
        !forceAnchorAudit &&
        !onlyExplicit &&
        lastObservedMs > 0 &&
        now - lastObservedMs > OBSERVED_WORKSPACE_MAX_AGE_MS
      ) {
        continue;
      }
      if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
        return { skipped: true, reason: 'exclusive_lock', anchorAudits };
      }
      const auditRes = auditMemoryAnchors({
        dataDir,
        workspaceRoot: wsRoot,
        workspaceHash: wsHash,
        now,
        force: Boolean(forceAnchorAudit),
        onlyIfGitHeadChanged: !(forceAnchorAudit || afterMining),
        throttleMs: safeAnchorThrottleMs,
        settings,
        skipIfLocked: true
      });
      if (auditRes?.skipped && auditRes.reason === 'exclusive_lock') {
        return { skipped: true, reason: 'exclusive_lock', anchorAudits };
      }
      if (!auditRes?.skipped) {
        anyAudited = true;
      }
      anchorAudits.push(auditRes);
    }
    if (anyAudited) {
      lastAnchorAuditAt = now;
    }
    return { skipped: false, reason: '', anchorAudits };
  }

  async function executeTask1({
    now,
    forceCollect = false,
    forcePrune = false,
    forceMining = false,
    forceAnchorAudit = false,
    targetWorkspaces = null
  } = {}) {
    const settings = safeGetSettings();
    if (!isEvolutionEnabledFromSettings(settings)) {
      return { ok: true, skipped: true, reason: 'disabled' };
    }
    if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
      return { ok: true, skipped: true, reason: 'exclusive_lock' };
    }

    const merge = mergePendingSignalsFile({ dataDir, now, skipIfLocked: true });
    if (merge?.skipped && merge.reason === 'exclusive_lock') {
      return { ok: true, skipped: true, reason: 'exclusive_lock', merge };
    }

    const resolveTags = (wsHash) => resolveWorkspaceStackTags(wsHash, settings, now);
    let feedback = consumeMemoryFeedbackSignals({
      dataDir,
      now,
      skipIfLocked: true,
      resolveStackTags: resolveTags
    });
    if (feedback?.skipped && feedback.reason === 'exclusive_lock') {
      return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback };
    }

    lastMergeAt = now;

    let friction = null;
    if (isFrictionCollectionEnabledFromSettings(settings)) {
      const collectDue = forceCollect || lastCollectAt === 0 || Math.abs(now - lastCollectAt) >= safeCollectIntervalMs;
      if (collectDue) {
        friction = collectFrictionSignalsOnce({
          dataDir,
          appDataDir,
          now,
          skipIfLocked: true,
          mergePending: false,
          resolveStackTags: resolveTags
        });
        if (friction?.skipped && friction.reason === 'exclusive_lock') {
          return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction };
        }
        lastCollectAt = now;
        if (friction?.feedback && !feedback?.staledMemories) {
          feedback = friction.feedback;
        }
      }
    }

    let prune = null;
    const pruneDue = forcePrune || lastPruneAt === 0 || Math.abs(now - lastPruneAt) >= safePruneIntervalMs;
    if (pruneDue) {
      prune = pruneEvolutionStore({ dataDir, now, skipIfLocked: true });
      if (prune?.skipped && prune.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, prune };
      }
      if (Number(prune?.archivedMemories || 0) > 0 && Array.isArray(prune.archivedWorkspaces)) {
        const rebuildTargets = new Set();
        for (const rawWs of prune.archivedWorkspaces) {
          if (!rawWs) {
            for (const knownWsHash of observedWorkspaces.keys()) {
              rebuildTargets.add(knownWsHash);
            }
            const projectsDir = join(dataDir, 'projects');
            if (existsSync(projectsDir)) {
              try {
                for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
                  if (entry.isDirectory() && existsSync(getMemoryIndexPath(entry.name, dataDir))) {
                    rebuildTargets.add(entry.name);
                  }
                }
              } catch {
                // 忽略扫描异常
              }
            }
          } else {
            rebuildTargets.add(rawWs);
          }
        }
        for (const wsHash of rebuildTargets) {
          if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) break;
          if (!observedWorkspaces.has(wsHash) && !existsSync(getMemoryIndexPath(wsHash, dataDir))) continue;
          let stackTags = resolveTags(wsHash);
          if (stackTags === null) {
            const prevIdx = readMemoryIndex(wsHash, { dataDir });
            stackTags = Array.isArray(prevIdx?.entries)
              ? [...new Set(prevIdx.entries.filter((e) => e.scope === 'stack' && e.stackTag).map((e) => e.stackTag))]
              : [];
          }
          rebuildMemoryIndex(wsHash, { dataDir, stackTags, now });
        }
      }
      lastPruneAt = now;
    }

    let mining = null;
    const miningInterval = resolveMiningIntervalMs(settings);
    const miningDue = forceMining || lastMiningAt === 0 || Math.abs(now - lastMiningAt) >= miningInterval;
    if (miningDue && !stopped) {
      mining = runDeterministicMining({
        dataDir,
        appDataDir,
        settings,
        now,
        skipIfLocked: true
      });
      if (mining?.skipped && mining.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, prune, mining };
      }
      if (!mining?.skipped) {
        lastMiningAt = now;
      }
    }

    let anchorAudits = null;
    if (!stopped) {
      const anchorRes = runAnchorAuditPass({
        now,
        settings,
        forceAnchorAudit,
        afterMining: Boolean(mining && !mining.skipped),
        targetWorkspaces
      });
      if (anchorRes.skipped && anchorRes.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, prune, mining };
      }
      anchorAudits = anchorRes.anchorAudits;
    }

    const miningCreated =
      Number(mining?.r1?.proposalsCreated || 0) +
      Number(mining?.r2?.proposalsCreated || 0) +
      Number(mining?.r3?.proposalsCreated || 0);
    const feedbackStaled = Number(feedback?.staledMemories || 0);
    const anchorStaled = Array.isArray(anchorAudits)
      ? anchorAudits.reduce((sum, item) => sum + Number(item?.staled || 0), 0)
      : 0;
    if (miningCreated > 0 || feedbackStaled > 0 || anchorStaled > 0) {
      emitUpdated({
        action: 'backgroundTask1',
        proposalsCreated: miningCreated,
        staledCount: feedbackStaled + anchorStaled
      });
    }

    return {
      ok: true,
      skipped: false,
      merge,
      feedback,
      friction,
      prune,
      mining,
      anchorAudits
    };
  }

  async function executeTask2({
    now,
    targetWorkspaces = null,
    onlyExplicit = false,
    forceRebuild = false
  } = {}) {
    const settings = safeGetSettings();
    if (!isEvolutionEnabledFromSettings(settings)) {
      return { ok: true, skipped: true, reason: 'disabled', workspaces: [] };
    }

    const targets = collectObservedWorkspaces(targetWorkspaces, { onlyExplicit, now });
    if (targets.length === 0) {
      lastBridgeAt = now;
      return { ok: true, skipped: false, reason: '', workspaces: [] };
    }

    let skippedLocked = checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now });
    const results = [];

    for (const { wsHash, wsRoot } of targets) {
      if (stopped) break;

      let stackTags = [];
      try {
        const policy = resolveEffectivePolicy(settings, wsRoot, {
          dataDir,
          now,
          emitEvents: false
        });
        stackTags = Array.isArray(policy?.stackTags) ? policy.stackTags : [];
      } catch {
        stackTags = [];
      }

      // 为观测到的工作区计算轻量模式建议（仅存内存供面板读取，绝不自动改配置）
      let suggestion = { shouldSuggest: false, reason: '' };
      try {
        suggestion = evaluateLightModeSuggestion(wsRoot, { dataDir });
      } catch {
        suggestion = { shouldSuggest: false, reason: '' };
      }
      lightModeSuggestions.set(wsHash, {
        workspaceRoot: wsRoot,
        workspaceHash: wsHash,
        ...suggestion,
        evaluatedAt: now
      });

      if (skippedLocked || checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
        skippedLocked = true;
        results.push({ workspaceRoot: wsRoot, workspaceHash: wsHash, skippedLocked: true });
        continue;
      }

      const bridgeRes = await syncLegacyMemoriesForWorkspace(wsRoot, {
        dataDir,
        claudeProjectsDir,
        upsertMemory: upsertProjectMemory,
        rebuildIndex: rebuildMemoryIndex,
        stackTags,
        now,
        skipIfLocked: true
      });

      if (bridgeRes?.skippedLocked) {
        skippedLocked = true;
        results.push({ workspaceRoot: wsRoot, workspaceHash: wsHash, ...bridgeRes });
        continue;
      }

      const stackTagsKey = stackTags.join('\u0000');
      const indexMissing = !readMemoryIndex(wsHash, { dataDir });
      const needsIndexRebuild =
        forceRebuild ||
        indexMissing ||
        !bridgedAtStartupSet.has(wsHash) ||
        lastStackTagsByHash.get(wsHash) !== stackTagsKey;

      let indexRebuilt = Number(bridgeRes?.upsertedCount || 0) > 0;
      if (!indexRebuilt && needsIndexRebuild) {
        if (!checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
          rebuildMemoryIndex(wsHash, { dataDir, stackTags, now });
          indexRebuilt = true;
        } else {
          skippedLocked = true;
        }
      }

      if (indexRebuilt || Number(bridgeRes?.upsertedCount || 0) > 0) {
        recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, dataDir, now });
      }

      if (!skippedLocked) {
        bridgedAtStartupSet.add(wsHash);
        lastStackTagsByHash.set(wsHash, stackTagsKey);
        lastBridgeByHash.set(wsHash, now);
        lastBridgeWallByHash.set(wsHash, Date.now());
      }

      results.push({
        workspaceRoot: wsRoot,
        workspaceHash: wsHash,
        stackTags,
        indexRebuilt,
        ...bridgeRes
      });
    }

    if (!skippedLocked) {
      lastBridgeAt = now;
    }

    const totalUpserted = results.reduce((sum, item) => sum + Number(item?.upsertedCount || 0), 0);
    if (totalUpserted > 0) {
      emitUpdated({
        action: 'backgroundTask2',
        upsertedCount: totalUpserted
      });
    }

    return {
      ok: true,
      skipped: skippedLocked,
      reason: skippedLocked ? 'exclusive_lock' : '',
      workspaces: results
    };
  }

  async function runSerializedStep(fn, { skipIfBusy = false } = {}) {
    if (stopped) {
      return { ok: false, skipped: true, reason: 'stopped' };
    }
    if (skipIfBusy && (inFlight || evolutionMaintenanceLocks.has(lockKey))) {
      return { ok: true, skipped: true, reason: 'in_flight' };
    }

    while (evolutionMaintenanceLocks.has(lockKey)) {
      try {
        await evolutionMaintenanceLocks.get(lockKey);
      } catch {
        // 忽略前置任务异常
      }
      if (stopped) {
        return { ok: false, skipped: true, reason: 'stopped' };
      }
    }

    const runPromise = (async () => {
      try {
        const res = await fn();
        const finishedAt = Date.now();
        lastRunAt = finishedAt;
        if (!res?.skipped) {
          lastOkAt = finishedAt;
          lastError = '';
          lastSummary = res?.summary || '演进与记忆维护已完成';
        } else if (res?.reason === 'disabled') {
          lastSummary = '演进模块已关闭，跳过本轮';
        } else if (res?.reason === 'exclusive_lock') {
          lastSummary = 'CLI 持有独占锁，已跳过本轮写入';
        }
        return res;
      } catch (err) {
        lastRunAt = Date.now();
        lastError = String(err?.message || '演进维护异常');
        lastSummary = `演进维护异常：${lastError}`;
        return { ok: false, skipped: false, reason: lastError };
      }
    })();

    inFlight = runPromise;
    evolutionMaintenanceLocks.set(lockKey, runPromise);
    try {
      return await runPromise;
    } finally {
      if (inFlight === runPromise) {
        inFlight = null;
      }
      if (evolutionMaintenanceLocks.get(lockKey) === runPromise) {
        evolutionMaintenanceLocks.delete(lockKey);
      }
    }
  }

  function runTask1Once({ now = Date.now(), forceCollect = false, forcePrune = false, skipIfBusy = true } = {}) {
    return runSerializedStep(
      () => executeTask1({ now, forceCollect, forcePrune }),
      { skipIfBusy }
    );
  }

  function runTask2Once({
    now = Date.now(),
    targetWorkspaces = null,
    onlyExplicit = false,
    forceRebuild = false,
    skipIfBusy = true
  } = {}) {
    return runSerializedStep(
      () => executeTask2({ now, targetWorkspaces, onlyExplicit, forceRebuild }),
      { skipIfBusy }
    );
  }

  function runOnce({
    now = Date.now(),
    workspaceRoots: extraRoots = null,
    force,
    forceCollect,
    forceBridge,
    forcePrune = false,
    forceMining = false,
    forceAnchorAudit = false
  } = {}) {
    const effectiveForce = force !== false;
    const doCollect = typeof forceCollect === 'boolean' ? forceCollect : effectiveForce;
    const doBridge = typeof forceBridge === 'boolean' ? forceBridge : effectiveForce;

    return runSerializedStep(async () => {
      const task1 = await executeTask1({
        now,
        forceCollect: doCollect,
        forcePrune: Boolean(forcePrune),
        forceMining: Boolean(forceMining),
        forceAnchorAudit: Boolean(forceAnchorAudit),
        targetWorkspaces: extraRoots
      });
      const task2 = stopped
        ? { ok: false, skipped: true, reason: 'stopped', workspaces: [] }
        : await executeTask2({
            now,
            targetWorkspaces: extraRoots,
            forceRebuild: doBridge
          });

      const skipped = Boolean(task1?.skipped && task2?.skipped);
      const reason = task1?.reason === 'exclusive_lock' || task2?.reason === 'exclusive_lock'
        ? 'exclusive_lock'
        : (task1?.reason || task2?.reason || '');
      const insertedSignals = Number(task1?.merge?.inserted || 0) + Number(task1?.friction?.inserted || 0);
      const bridgedWorkspaces = Array.isArray(task2?.workspaces) ? task2.workspaces.length : 0;

      return {
        ok: true,
        skipped,
        reason,
        summary: `归并/采集 ${insertedSignals} 条信号，桥接 ${bridgedWorkspaces} 个工作区`,
        task1,
        task2,
        lightModeSuggestions: getLightModeSuggestions()
      };
    }, { skipIfBusy: false });
  }

  function runMiningNow({
    now = Date.now(),
    workspaceRoot = '',
    workspaceHash = '',
    force = true,
    forceCollect = true,
    forceAnchorAudit = true
  } = {}) {
    return runSerializedStep(async () => {
      const settings = safeGetSettings();
      if (!isEvolutionEnabledFromSettings(settings)) {
        return { ok: true, skipped: true, reason: 'disabled' };
      }
      if (checkExclusiveLockSkip({ dataDir, skipIfLocked: true, now })) {
        return { ok: true, skipped: true, reason: 'exclusive_lock' };
      }

      const merge = mergePendingSignalsFile({ dataDir, now, skipIfLocked: true });
      if (merge?.skipped && merge.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge };
      }

      const resolveTags = (wsHash) => resolveWorkspaceStackTags(wsHash, settings, now);
      const feedback = consumeMemoryFeedbackSignals({
        dataDir,
        now,
        skipIfLocked: true,
        resolveStackTags: resolveTags
      });
      if (feedback?.skipped && feedback.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback };
      }
      lastMergeAt = now;

      let friction = null;
      if (forceCollect && isFrictionCollectionEnabledFromSettings(settings)) {
        friction = collectFrictionSignalsOnce({
          dataDir,
          appDataDir,
          now,
          skipIfLocked: true,
          mergePending: false,
          resolveStackTags: resolveTags
        });
        if (friction?.skipped && friction.reason === 'exclusive_lock') {
          return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction };
        }
        lastCollectAt = now;
      }

      const miningInterval = resolveMiningIntervalMs(settings);
      const miningDue = force !== false || lastMiningAt === 0 || Math.abs(now - lastMiningAt) >= miningInterval;
      let mining = null;
      if (miningDue) {
        mining = runDeterministicMining({
          dataDir,
          appDataDir,
          settings,
          workspaceRoot: typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '',
          workspaceHash: typeof workspaceHash === 'string' ? workspaceHash.trim() : '',
          now,
          skipIfLocked: true
        });
        if (mining?.skipped && mining.reason === 'exclusive_lock') {
          return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, mining };
        }
        if (!mining?.skipped) {
          lastMiningAt = now;
        }
      }

      const cleanWsRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
      const anchorRes = runAnchorAuditPass({
        now,
        settings,
        forceAnchorAudit: Boolean(forceAnchorAudit),
        afterMining: Boolean(mining && !mining.skipped),
        targetWorkspaces: cleanWsRoot ? [cleanWsRoot] : null,
        onlyExplicit: Boolean(cleanWsRoot)
      });
      if (anchorRes.skipped && anchorRes.reason === 'exclusive_lock') {
        return { ok: true, skipped: true, reason: 'exclusive_lock', merge, feedback, friction, mining };
      }

      let summaryWsHash = typeof workspaceHash === 'string' ? workspaceHash.trim() : '';
      if (!summaryWsHash && cleanWsRoot) {
        try {
          summaryWsHash = computeWorkspaceHash(cleanWsRoot, { requireExists: false });
        } catch {
          summaryWsHash = '';
        }
      }
      const evoSummary = getEvolutionSummary({ dataDir, workspaceHash: summaryWsHash });
      const miningOk = mining ? mining.ok !== false : true;
      return {
        ok: miningOk,
        skipped: false,
        reason: miningOk ? '' : (mining?.reason || 'mining_error'),
        summary: formatDeterministicMiningSummary({
          mining,
          anchorAudit: anchorRes.anchorAudits,
          summary: evoSummary
        }),
        merge,
        feedback,
        friction,
        mining,
        anchorAudit: anchorRes.anchorAudits
      };
    }, { skipIfBusy: false });
  }

  function runBridgeNow({
    now = Date.now(),
    workspaceRoot = '',
    targetWorkspaces = null,
    onlyExplicit = false,
    forceRebuild = true
  } = {}) {
    const cleanWsRoot = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
    const targets = targetWorkspaces || (cleanWsRoot ? [cleanWsRoot] : null);
    return runSerializedStep(async () => {
      const res = await executeTask2({
        now,
        targetWorkspaces: targets,
        onlyExplicit: Boolean(onlyExplicit || cleanWsRoot),
        forceRebuild: forceRebuild !== false
      });
      const bridgedCount = Array.isArray(res?.workspaces) ? res.workspaces.length : 0;
      return {
        ...res,
        summary: res?.skipped
          ? (res.reason === 'exclusive_lock' ? 'CLI 持有独占锁，已跳过跨端桥接' : '演进模块已关闭，已跳过跨端桥接')
          : `跨端记忆桥接完成（${bridgedCount} 个工作区）`
      };
    }, { skipIfBusy: false });
  }

  function observeWorkspace(workspaceRoot) {
    if (stopped || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return null;
    const entry = tryRegisterWorkspace(workspaceRoot, null, null, { observedAt: Date.now() });
    if (!entry) return null;
    if (!lastBridgeByHash.has(entry.wsHash)) {
      notifyWorkspaceChanged(entry.wsRoot);
    }
    return entry;
  }

  function notifyWorkspaceChanged(workspaceRoot) {
    if (stopped || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return false;
    const entry = tryRegisterWorkspace(workspaceRoot, null, null, { observedAt: Date.now() });
    if (!entry) return false;

    const prevAt = lastBridgeWallByHash.get(entry.wsHash) || 0;
    const nowWall = Date.now();
    if (prevAt > 0 && nowWall - prevAt < safeWorkspaceThrottleMs) {
      return false;
    }

    pendingWorkspaceTargets.add(entry.wsRoot);
    if (!workspaceTriggerTimer && started && !stopped) {
      workspaceTriggerTimer = setTimeout(() => {
        workspaceTriggerTimer = null;
        if (stopped || pendingWorkspaceTargets.size === 0) return;
        const targets = [...pendingWorkspaceTargets];
        pendingWorkspaceTargets.clear();
        void runTask2Once({
          targetWorkspaces: targets,
          onlyExplicit: true,
          skipIfBusy: false
        });
      }, 0);
      if (typeof workspaceTriggerTimer.unref === 'function') {
        workspaceTriggerTimer.unref();
      }
    }
    return true;
  }

  function start() {
    if (started || stopped) return;
    started = true;

    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      void runSerializedStep(async () => {
        const now = Date.now();
        const task1 = await executeTask1({ now, forceCollect: false, forcePrune: false });
        const task2 = stopped
          ? { ok: false, skipped: true, reason: 'stopped', workspaces: [] }
          : await executeTask2({ now, forceRebuild: false });
        const reason = task1?.reason === 'exclusive_lock' || task2?.reason === 'exclusive_lock'
          ? 'exclusive_lock'
          : (task1?.reason || task2?.reason || '');
        return {
          ok: true,
          skipped: Boolean(task1?.skipped && task2?.skipped),
          reason,
          summary: '启动异步演进与记忆维护完成',
          task1,
          task2
        };
      }, { skipIfBusy: true });
    }, safeInitialDelayMs);
    if (typeof initialTimer.unref === 'function') {
      initialTimer.unref();
    }

    mergeTimer = setInterval(() => {
      if (stopped) return;
      void runTask1Once({ skipIfBusy: true });
    }, safeMergeIntervalMs);
    if (typeof mergeTimer.unref === 'function') {
      mergeTimer.unref();
    }

    bridgeTimer = setInterval(() => {
      if (stopped) return;
      void runTask2Once({ skipIfBusy: true });
    }, safeBridgeIntervalMs);
    if (typeof bridgeTimer.unref === 'function') {
      bridgeTimer.unref();
    }
  }

  async function stop() {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (mergeTimer) {
      clearInterval(mergeTimer);
      mergeTimer = null;
    }
    if (bridgeTimer) {
      clearInterval(bridgeTimer);
      bridgeTimer = null;
    }
    if (workspaceTriggerTimer) {
      clearTimeout(workspaceTriggerTimer);
      workspaceTriggerTimer = null;
    }
    pendingWorkspaceTargets.clear();
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // 停机等待阶段忽略异常
      }
    }
  }

  function getLightModeSuggestion(workspaceRoot) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return null;
    try {
      const normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: false });
      const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
      const cached = lightModeSuggestions.get(wsHash);
      return cached ? { ...cached } : null;
    } catch {
      return null;
    }
  }

  function getLightModeSuggestions() {
    const out = {};
    for (const [wsHash, item] of lightModeSuggestions.entries()) {
      out[wsHash] = { ...item };
    }
    return out;
  }

  function getObservedWorkspaces() {
    return Array.from(observedWorkspaces.values());
  }

  function getStatus() {
    const settings = safeGetSettings();
    return {
      id: 'evolutionMaintainer',
      enabled: isEvolutionEnabledFromSettings(settings),
      frictionCollectionEnabled: isFrictionCollectionEnabledFromSettings(settings),
      running: Boolean(inFlight),
      stopped,
      mergeIntervalMs: safeMergeIntervalMs,
      collectIntervalMs: safeCollectIntervalMs,
      pruneIntervalMs: safePruneIntervalMs,
      bridgeIntervalMs: safeBridgeIntervalMs,
      lastRunAt,
      lastOkAt,
      lastMergeAt,
      lastCollectAt,
      lastMiningAt,
      lastAnchorAuditAt,
      lastPruneAt,
      lastBridgeAt,
      lastError,
      lastSummary,
      observedWorkspacesCount: observedWorkspaces.size,
      lightModeSuggestionsCount: lightModeSuggestions.size
    };
  }

  return {
    start,
    stop,
    runOnce,
    runTask1Once,
    runTask2Once,
    runMiningNow,
    runBridgeNow,
    observeWorkspace,
    notifyWorkspaceChanged,
    getLightModeSuggestion,
    getLightModeSuggestions,
    getObservedWorkspaces,
    getStatus
  };
}

function writeRuntimeRecord(runtimeFile, payload) {
  atomicWriteFileSync(runtimeFile, JSON.stringify(payload, null, 2) + '\n');
  try {
    chmodSync(runtimeFile, 0o600);
  } catch {
    // Windows 等不支持 POSIX mode 的文件系统忽略 chmod 异常
  }
}

function resolveDefaultPluginRoot() {
  if (process.env.PLUGIN_ROOT) return resolve(process.env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..'),
    resolve(here, '../..')
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'plugin.json'))) return dir;
  }
  return candidates[0];
}

/**
 * 启动天工 Native Bridge Sidecar（可供测试直接导入编程式启停）
 */
export async function startSidecar(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir);
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const version = typeof options.version === 'string' && options.version
    ? options.version
    : FALLBACK_VERSION;
  const runtimeDir = getRuntimeDir(dataDir);
  const settingsPath = getSettingsPath(dataDir);
  const updateStatePath = getUpdateStatePath(dataDir);
  const settingsPollMs = Number.isFinite(Number(options.settingsPollMs)) && Number(options.settingsPollMs) >= 100
    ? Number(options.settingsPollMs)
    : DEFAULT_SETTINGS_POLL_MS;
  const registerSignals = options.registerSignals !== false;
  const exitProcess = Boolean(options.exitProcess);

  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(runtimeDir, 0o700);
  } catch {
    // Windows 等不支持 POSIX mode 的文件系统忽略 chmod 异常
  }
  pruneStaleRuntimeRecords(runtimeDir, { currentPid: process.pid });

  let currentSettings = loadSettings({ dataDir });
  let lastSettingsFingerprint = readFileFingerprint(settingsPath);
  reconcileReleaseNotesState({
    dataDir,
    pluginRoot,
    currentVersion: readInstalledVersion(pluginRoot, version)
  });
  let lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
  const startedAt = Date.now();
  let cdpBridge = null;
  let pricingSync = null;
  let quotaSampler = null;
  let cacheMonitor = null;
  let contextLedgerMonitor = null;
  let evolutionMaintainer = null;
  let reminderEngine = null;
  let sessionSearchIndexer = null;

  const supervisor = createServerSupervisor({
    dataDir,
    getSettings: () => currentSettings,
    onEvent: (evt) => {
      if (evt?.server?.workspaceRoot && evolutionMaintainer) {
        evolutionMaintainer.observeWorkspace(evt.server.workspaceRoot);
      }
      if (!cdpBridge || !evt?.type) return;
      if (evt.type === 'server-state' || evt.type === 'server-logs') {
        void cdpBridge.broadcastEvent(evt.type, evt);
      }
    },
    ...(options.supervisorOptions || {})
  });

  const effectiveEvolutionAppDataDir = options.appDataDir || (options.dataDir ? join(dataDir, '.isolated-app') : undefined);
  const effectiveSearchAppDataDir = options.appDataDir || (options.dataDir ? join(dataDir, '.isolated-app') : undefined);
  const effectiveSearchClaudeDir = options.claudeProjectsDir || (options.dataDir ? join(dataDir, '.isolated-claude-projects') : undefined);
  function getFreshSettingsForEvolution() {
    const fp = readFileFingerprint(settingsPath);
    if (fp !== lastSettingsFingerprint) {
      return loadSettings({ dataDir });
    }
    return currentSettings;
  }

  cdpBridge = createCdpBridge({
    dataDir,
    appDataDir: options.appDataDir,
    searchAppDataDir: effectiveSearchAppDataDir,
    claudeProjectsDir: options.claudeProjectsDir,
    pluginRoot,
    version,
    startedAt,
    supervisor,
    getSettings: () => currentSettings,
    isOverviewEnabled: () => isOverviewPanelEnabled(currentSettings),
    getSearchIndexerState: () => ({ indexing: Boolean(sessionSearchIndexer?.isIndexing?.()) }),
    getServiceWorkers: () => ({
      quotaSampler,
      cacheMonitor,
      contextLedgerMonitor,
      pricingSync,
      evolutionMaintainer,
      reminderEngine,
      sessionSearchIndexer
    }),
    onSettingsUpdated: () => reloadSettings(),
    onRefreshQuota: (opts) => (quotaSampler ? quotaSampler.sampleNow(opts) : null),
    onRefreshCacheStats: (opts) => (cacheMonitor ? cacheMonitor.scanNow({ force: true, ...(opts || {}) }) : null),
    onRefreshContextLedger: (opts) => (contextLedgerMonitor ? contextLedgerMonitor.triggerNow({ force: true, ...(opts || {}) }) : null),
    onRefreshPricing: (opts) => (
      pricingSync
        ? pricingSync.syncNow({ force: true, ...(opts || {}) })
        : refreshPricingCache({ dataDir, force: true })
    ),
    onUpdateStateWritten: () => {
      lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
    },
    onRequestSelfRestart: () => shutdown('self-update'),
    ...(options.cdpBridgeOptions || {})
  });

  hydrateRuntimePricing({ dataDir });
  if (!options.disablePricingSync && process.env.TIANGONG_DISABLE_PRICING_SYNC !== '1') {
    const enablePricingSync = options.enablePricingSync ?? Boolean(!options.dataDir);
    if (enablePricingSync) {
      pricingSync = startPricingSync({
        dataDir,
        ...(options.pricingSyncOptions || {})
      });
    }
  }

  // 启动时将历史 quota-samples.json 一次性静默迁移至冷热分库 SQLite（剔除空转幽灵并回算无偏校准）
  try {
    migrateLegacyQuotaStoreIfNeeded({ dataDir, appDataDir: options.appDataDir });
  } catch {
    // Fail-Open：忽略迁移异常
  }

  if (!options.disableQuotaSampler && process.env.TIANGONG_DISABLE_QUOTA_SAMPLER !== '1') {
    const enableUsageObservation = options.enableUsageObservation ?? Boolean(options.appDataDir || !options.dataDir);
    const resolveAccountEmail = options.resolveAccountEmail ?? Boolean(options.appDataDir || !options.dataDir);
    quotaSampler = startQuotaSampler({
      dataDir,
      appDataDir: options.appDataDir,
      enableUsageObservation,
      resolveAccountEmail,
      getSettings: () => currentSettings,
      onSampled: (quota) => {
        if (cdpBridge && quota) {
          const freshness = currentSettings?.modules?.quotaGuard?.quota?.freshnessMinutes ?? 10;
          const history = readQuotaHistory({
            dataDir,
            appDataDir: options.appDataDir,
            rangeDays: 30,
            includeCheckpoints: false,
            limit: 500,
            freshnessMinutes: freshness
          });
          void cdpBridge.broadcastEvent('quota-updated', { ...quota, history });
        }
      },
      ...(options.quotaSamplerOptions || {})
    });
  }

  if (!options.disableCacheMonitor && process.env.TIANGONG_DISABLE_CACHE_MONITOR !== '1') {
    cacheMonitor = startCacheMonitor({
      dataDir,
      appDataDir: options.appDataDir,
      getSettings: () => currentSettings,
      onUpdated: (stats) => {
        if (cdpBridge && stats) {
          void cdpBridge.broadcastEvent('cache-stats-updated', stats);
        }
      },
      ...(options.cacheMonitorOptions || {})
    });
  }

  if (!options.disableContextLedger && process.env.TIANGONG_DISABLE_CONTEXT_LEDGER !== '1') {
    contextLedgerMonitor = startContextLedgerMonitor({
      dataDir,
      appDataDir: options.appDataDir,
      getSettings: () => currentSettings,
      beforeScan: ({ now } = {}) => {
        scanPrefixFingerprintsOnce({ dataDir, appDataDir: options.appDataDir, now });
      },
      onUpdate: (info) => {
        if (cdpBridge) {
          void cdpBridge.broadcastEvent('insights-updated', info ?? {});
        }
      },
      ...(options.contextLedgerOptions || {})
    });
  }

  if (!options.disableEvolution && process.env.TIANGONG_DISABLE_EVOLUTION !== '1') {
    evolutionMaintainer = createEvolutionMaintainer({
      dataDir,
      appDataDir: effectiveEvolutionAppDataDir,
      claudeProjectsDir: options.claudeProjectsDir,
      workspaceRoots: options.workspaceRoots,
      workspaceRoot: options.workspaceRoot,
      getSettings: getFreshSettingsForEvolution,
      supervisor,
      onUpdated: (info) => {
        if (cdpBridge && info) {
          if (typeof cdpBridge.broadcastEvolutionUpdated === 'function') {
            cdpBridge.broadcastEvolutionUpdated(info);
          } else {
            void cdpBridge.broadcastEvent('evolution-updated', info);
          }
        }
      },
      mergeIntervalMs: options.evolutionMergeIntervalMs,
      collectIntervalMs: options.evolutionCollectIntervalMs,
      pruneIntervalMs: options.evolutionPruneIntervalMs,
      bridgeIntervalMs: options.evolutionBridgeIntervalMs,
      miningIntervalMs: options.evolutionMiningIntervalMs,
      anchorThrottleMs: options.evolutionAnchorThrottleMs,
      workspaceThrottleMs: options.evolutionWorkspaceThrottleMs,
      initialDelayMs: options.evolutionInitialDelayMs,
      ...(options.evolutionOptions || {})
    });
  }

  if (!options.disableReminderEngine && process.env.TIANGONG_DISABLE_REMINDER_ENGINE !== '1') {
    reminderEngine = createReminderEngine({
      dataDir,
      getSettings: () => currentSettings,
      onReminder: (payload) => {
        if (cdpBridge && payload) {
          void cdpBridge.broadcastEvent('reminder', payload);
        }
      },
      ...(options.reminderIntervalMs !== undefined ? { intervalMs: options.reminderIntervalMs } : {}),
      ...(options.reminderEngineOptions || {})
    });
  }

  if (!options.disableSessionSearch && process.env.TIANGONG_DISABLE_SESSION_SEARCH !== '1') {
    sessionSearchIndexer = startSessionSearchIndexer({
      dataDir,
      appDataDir: effectiveSearchAppDataDir,
      claudeProjectsDir: effectiveSearchClaudeDir,
      getSettings: getFreshSettingsForEvolution,
      initialDelayMs: options.searchInitialDelayMs ?? 60000,
      intervalMs: options.searchIntervalMs ?? 5 * 60 * 1000,
      catchupDelayMs: options.searchCatchupDelayMs ?? 1000,
      onUpdate: (info) => {
        if (cdpBridge && info?.indexedDocs > 0) {
          void cdpBridge.broadcastEvent('session-search-updated', info);
        }
      },
      ...(options.sessionSearchOptions || {})
    });
  }

  let reloadChain = Promise.resolve();
  function reloadSettings() {
    const run = reloadChain.then(async () => {
      const prevSettings = currentSettings;
      currentSettings = loadSettings({ dataDir });
      lastSettingsFingerprint = readFileFingerprint(settingsPath);
      if (sessionSearchIndexer) {
        const prevEnabled = prevSettings?.enabled !== false &&
          prevSettings?.modules?.insights?.enabled !== false &&
          prevSettings?.modules?.insights?.search?.enabled !== false;
        const nextEnabled = currentSettings?.enabled !== false &&
          currentSettings?.modules?.insights?.enabled !== false &&
          currentSettings?.modules?.insights?.search?.enabled !== false;
        const prevClaude = prevSettings?.modules?.insights?.search?.indexClaudeHistory === true;
        const nextClaude = currentSettings?.modules?.insights?.search?.indexClaudeHistory === true;
        if ((!prevEnabled && nextEnabled) || (nextEnabled && !prevClaude && nextClaude)) {
          void sessionSearchIndexer.triggerNow().catch(() => {});
        }
      }
      return cdpBridge.syncSettings();
    });
    reloadChain = run.catch(() => {});
    return run;
  }

  let shutdownPromise = null;
  let settingsTimer = null;
  let runtimeFile = '';
  let signalHandlers = null;

  const token = typeof options.token === 'string' && options.token
    ? options.token
    : randomBytes(24).toString('hex');

  const controlServer = createControlServer({
    token,
    version,
    dataDir,
    supervisor,
    getCdpStatus: () => cdpBridge.getStatus(),
    getSettingsEnabled: () => isOverviewPanelEnabled(currentSettings),
    onReloadSettings: reloadSettings,
    onRpc: (method, params) => cdpBridge.dispatchRpc(method, params),
    onWorkspaceChanged: (workspaceRoot) => {
      if (workspaceRoot && evolutionMaintainer) {
        evolutionMaintainer.notifyWorkspaceChanged(workspaceRoot);
      }
      if (cdpBridge && workspaceRoot) {
        void cdpBridge.broadcastEvent('server-state', { workspaceRoot, refresh: true });
      }
    },
    onRequestStop: () => shutdown('control-api'),
    ...(options.controlServerOptions || {})
  });

  const startedControl = await controlServer.start(options.port || 0);
  runtimeFile = join(runtimeDir, `${process.pid}-${randomUUID()}.json`);
  writeRuntimeRecord(runtimeFile, {
    id: SIDECAR_ID,
    pid: process.pid,
    version,
    port: startedControl.port,
    token: startedControl.token,
    startedAt: Date.now()
  });

  cdpBridge.start();
  if (evolutionMaintainer) {
    evolutionMaintainer.start();
  }
  if (reminderEngine) {
    reminderEngine.start();
  }

  settingsTimer = setInterval(() => {
    const nextFingerprint = readFileFingerprint(settingsPath);
    if (nextFingerprint !== lastSettingsFingerprint) {
      lastSettingsFingerprint = nextFingerprint;
      void reloadSettings().catch(() => {
        // 定时重载异常忽略，下一周期重试
      });
    }
    const nextUpdateFingerprint = readFileFingerprint(updateStatePath);
    if (nextUpdateFingerprint !== lastUpdateStateFingerprint) {
      const reconciled = reconcileReleaseNotesState({
        dataDir,
        pluginRoot,
        currentVersion: readInstalledVersion(pluginRoot, version)
      });
      lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
      if (cdpBridge) {
        void cdpBridge.broadcastEvent('update-state-changed', { updateState: reconciled });
      }
    }
  }, settingsPollMs);
  if (typeof settingsTimer.unref === 'function') {
    settingsTimer.unref();
  }

  async function shutdown(reason = 'manual') {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (settingsTimer) {
        clearInterval(settingsTimer);
        settingsTimer = null;
      }

      if (pricingSync) {
        try {
          pricingSync.stop();
        } catch {
          // 忽略官方定价同步器停机异常
        }
        pricingSync = null;
      }

      if (quotaSampler) {
        try {
          quotaSampler.stop();
        } catch {
          // 忽略额度采集器停机异常
        }
        quotaSampler = null;
      }

      if (cacheMonitor) {
        try {
          cacheMonitor.stop();
        } catch {
          // 忽略缓存监测器停机异常
        }
        cacheMonitor = null;
      }

      if (contextLedgerMonitor) {
        try {
          contextLedgerMonitor.stop();
        } catch {
          // 忽略上下文账本监测器停机异常
        }
        contextLedgerMonitor = null;
      }

      if (evolutionMaintainer) {
        try {
          await evolutionMaintainer.stop();
        } catch {
          // 忽略演进维护器停机异常
        }
        evolutionMaintainer = null;
      }

      if (reminderEngine) {
        try {
          reminderEngine.stop();
        } catch {
          // 忽略轻提醒引擎停机异常
        }
        reminderEngine = null;
      }

      if (sessionSearchIndexer) {
        try {
          await sessionSearchIndexer.stop();
        } catch {
          // 忽略跨会话全文检索索引器停机异常
        }
        sessionSearchIndexer = null;
      }

      if (signalHandlers) {
        process.off('SIGINT', signalHandlers.onSigInt);
        process.off('SIGTERM', signalHandlers.onSigTerm);
        signalHandlers = null;
      }

      const shouldStopServers = currentSettings?.modules?.devServers?.stopOnHostExit !== false;
      if (shouldStopServers) {
        try {
          await supervisor.stopAll();
        } catch {
          // 忽略停机阶段清理异常
        }
      }

      try {
        await cdpBridge.stop();
      } catch {
        // 忽略 CDP 停机异常
      }

      try {
        await controlServer.close();
      } catch {
        // 忽略 HTTP 服务关闭异常
      }

      if (runtimeFile) {
        try {
          unlinkSync(runtimeFile);
        } catch {
          // 运行记录已被移除时忽略
        }
      }

      if (exitProcess) {
        process.exit(0);
      }
      return { stopped: true, reason };
    })();
    return shutdownPromise;
  }

  if (registerSignals) {
    const onSigInt = () => {
      void shutdown('SIGINT');
    };
    const onSigTerm = () => {
      void shutdown('SIGTERM');
    };
    signalHandlers = { onSigInt, onSigTerm };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  return {
    id: SIDECAR_ID,
    version,
    pid: process.pid,
    port: startedControl.port,
    token: startedControl.token,
    runtimeFile,
    supervisor,
    cdpBridge,
    controlServer,
    pricingSync,
    quotaSampler,
    cacheMonitor,
    contextLedgerMonitor,
    evolutionMaintainer,
    reminderEngine,
    sessionSearchIndexer,
    runEvolutionMaintenanceOnce: (opts) => (
      evolutionMaintainer
        ? evolutionMaintainer.runOnce(opts)
        : Promise.resolve({ ok: false, skipped: true, reason: 'disabled' })
    ),
    getEvolutionStatus: () => (evolutionMaintainer ? evolutionMaintainer.getStatus() : null),
    getLightModeSuggestions: () => (evolutionMaintainer ? evolutionMaintainer.getLightModeSuggestions() : {}),
    reloadSettings,
    shutdown
  };
}

function isDirectEntry() {
  if (process.env.TIANGONG_SIDECAR_NO_AUTOSTART === '1') return false;
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const resolvedArg = resolve(entryArg);
  const selfPath = resolve(fileURLToPath(import.meta.url));
  if (resolvedArg === selfPath) return true;
  const normalizedArg = resolvedArg.replace(/\\/g, '/').toLowerCase();
  if (normalizedArg.endsWith('/sidecars/native-bridge/main.mjs')) return true;
  if (normalizedArg.endsWith('/dist/sidecar.mjs')) return true;
  if (normalizedArg.endsWith('/src/sidecar/main.mjs')) return true;
  return false;
}

if (isDirectEntry()) {
  startSidecar({ exitProcess: true }).catch((err) => {
    process.stderr.write(`[TianGong Sidecar] 启动失败：${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
