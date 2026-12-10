/**
 * 本地开发服务器进程树守护引擎
 * - 零第三方依赖，仅使用 Node.js 内置模块与天工核心/配置/端口/日志模块
 * - 按 instanceKey 串行加锁防竞态；支持双栈端口探测、autoPort 顺延、崩溃捕获、进程树清理与日志事件节流
 */

import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { isPidAlive } from '../../core/atomic-fs.mjs';
import { loadSettings } from '../../core/settings.mjs';
import {
  loadWorkspaceServerConfigs,
  normalizeWorkspaceRoot,
  resolveSafeCwd,
  workspaceHash
} from './config.mjs';
import { detectWorkspaceServers } from './detector.mjs';
import { createLogBuffer, extractLocalUrl } from './log-buffer.mjs';
import {
  buildSafeSpawnSpec,
  findFreePort,
  findPortOwner,
  isPortFree,
  isPortListening,
  killPortOwner,
  killProcessTree,
  rewritePortInArgs
} from './ports.mjs';

const ACTIVE_MANAGED_STATUSES = new Set(['starting', 'running', 'stopping']);
const ACTIVE_DISPLAY_STATUSES = new Set(['starting', 'running', 'stopping', 'attached']);
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_EPHEMERAL_ENV_KEYS = 64;

function sanitizeEphemeralEnv(rawEnv) {
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return {};
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(rawEnv)) {
    if (count >= MAX_EPHEMERAL_ENV_KEYS) break;
    const key = String(rawKey || '').trim();
    if (!key || FORBIDDEN_ENV_KEYS.has(key) || /[\0\r\n=]/.test(key)) continue;
    if (rawVal === null || rawVal === undefined) continue;
    if (typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean') {
      out[key] = String(rawVal);
      count += 1;
    }
  }
  return out;
}

function createCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function cloneConfig(config) {
  const cloned = {
    ...config,
    runtimeArgs: Array.isArray(config?.runtimeArgs) ? [...config.runtimeArgs] : [],
    env: config?.env && typeof config.env === 'object' ? { ...config.env } : {}
  };
  if (Array.isArray(config?.dependsOn)) {
    cloned.dependsOn = [...config.dependsOn];
  }
  if (config?.readyCheck && typeof config.readyCheck === 'object') {
    cloned.readyCheck = {
      ...config.readyCheck,
      ...(Array.isArray(config.readyCheck.expectStatus)
        ? { expectStatus: [...config.readyCheck.expectStatus] }
        : {})
    };
  }
  if (config?.autoRestart && typeof config.autoRestart === 'object') {
    cloned.autoRestart = { ...config.autoRestart };
  }
  return cloned;
}

function toConfigMap(configsByName) {
  const map = new Map();
  if (configsByName instanceof Map) {
    for (const [key, cfg] of configsByName.entries()) {
      const name = typeof cfg?.name === 'string' && cfg.name.trim() ? cfg.name.trim() : String(key || '').trim();
      if (name && cfg && typeof cfg === 'object') {
        map.set(name, cfg);
      }
    }
    return map;
  }
  if (Array.isArray(configsByName)) {
    for (const cfg of configsByName) {
      const name = typeof cfg?.name === 'string' ? cfg.name.trim() : '';
      if (name) map.set(name, cfg);
    }
    return map;
  }
  if (configsByName && typeof configsByName === 'object') {
    for (const [key, cfg] of Object.entries(configsByName)) {
      if (FORBIDDEN_CONFIG_KEYS.has(key)) continue;
      const name = typeof cfg?.name === 'string' && cfg.name.trim() ? cfg.name.trim() : key.trim();
      if (name && cfg && typeof cfg === 'object') {
        map.set(name, cfg);
      }
    }
  }
  return map;
}

/**
 * 使用 Kahn 算法解析服务拓扑启动顺序（被依赖者在前），检测未知依赖与环依赖
 */
export function resolveDependencyOrder(configsByName, targetNames) {
  const map = toConfigMap(configsByName);
  const rawTargets = targetNames === undefined || targetNames === null
    ? Array.from(map.keys())
    : Array.from(targetNames);

  const uniqueTargets = [];
  const targetSeen = new Set();
  for (const item of rawTargets) {
    const name = typeof item === 'string' ? item.trim() : '';
    if (!name || targetSeen.has(name)) continue;
    targetSeen.add(name);
    uniqueTargets.push(name);
  }
  if (uniqueTargets.length === 0) return [];

  const subgraph = new Map();
  const bfsQueue = [...uniqueTargets];
  while (bfsQueue.length > 0) {
    const currentName = bfsQueue.shift();
    if (subgraph.has(currentName)) continue;
    const cfg = map.get(currentName);
    if (!cfg) {
      throw createCodedError(`目标或依赖服务 "${currentName}" 未配置`, 'DEPENDENCY_UNKNOWN', {
        dependency: currentName
      });
    }
    const deps = [];
    const depSeen = new Set();
    if (Array.isArray(cfg.dependsOn)) {
      for (const rawDep of cfg.dependsOn) {
        const dep = typeof rawDep === 'string' ? rawDep.trim() : '';
        if (!dep || depSeen.has(dep)) continue;
        depSeen.add(dep);
        if (!map.has(dep)) {
          throw createCodedError(
            `服务 "${currentName}" 依赖的未知服务 "${dep}" 不存在`,
            'DEPENDENCY_UNKNOWN',
            { server: currentName, dependency: dep }
          );
        }
        deps.push(dep);
        if (!subgraph.has(dep)) {
          bfsQueue.push(dep);
        }
      }
    }
    subgraph.set(currentName, deps);
  }

  const inDegree = new Map();
  const dependents = new Map();
  for (const name of subgraph.keys()) {
    inDegree.set(name, 0);
    dependents.set(name, []);
  }
  for (const [name, deps] of subgraph.entries()) {
    inDegree.set(name, deps.length);
    for (const dep of deps) {
      dependents.get(dep).push(name);
    }
  }

  const zeroQueue = [];
  for (const [name, deg] of inDegree.entries()) {
    if (deg === 0) zeroQueue.push(name);
  }

  const order = [];
  while (zeroQueue.length > 0) {
    const node = zeroQueue.shift();
    order.push(node);
    for (const dependent of dependents.get(node) || []) {
      const nextDeg = inDegree.get(dependent) - 1;
      inDegree.set(dependent, nextDeg);
      if (nextDeg === 0) {
        zeroQueue.push(dependent);
      }
    }
  }

  if (order.length < subgraph.size) {
    const orderSet = new Set(order);
    const visitState = new Map();
    const stack = [];
    let cycleNodes = null;

    const dfs = (u) => {
      visitState.set(u, 1);
      stack.push(u);
      for (const dep of subgraph.get(u) || []) {
        const st = visitState.get(dep) || 0;
        if (st === 1) {
          const idx = stack.indexOf(dep);
          cycleNodes = stack.slice(idx).concat(dep);
          return true;
        }
        if (st === 0 && !orderSet.has(dep)) {
          if (dfs(dep)) return true;
        }
      }
      stack.pop();
      visitState.set(u, 2);
      return false;
    };

    for (const node of subgraph.keys()) {
      if (!orderSet.has(node) && (visitState.get(node) || 0) === 0) {
        if (dfs(node)) break;
      }
    }

    const cyclePath = Array.isArray(cycleNodes) && cycleNodes.length > 0
      ? cycleNodes.join(' -> ')
      : [...subgraph.keys()].filter((k) => !orderSet.has(k)).join(' -> ');

    throw createCodedError(`检测到服务依赖环：${cyclePath}`, 'DEPENDENCY_CYCLE', {
      cycle: cycleNodes || [],
      cyclePath
    });
  }

  return order;
}

function buildStoppedSnapshot(workspaceRoot, workspaceKey, config) {
  return {
    instanceKey: `${workspaceKey}::${config.name}`,
    workspaceRoot,
    workspaceName: basename(workspaceRoot) || workspaceRoot,
    name: config.name,
    source: config.source || 'launch.json',
    status: 'stopped',
    pid: null,
    configuredPort: Number.isInteger(config.port) ? config.port : null,
    actualPort: null,
    url: '',
    startedAt: null,
    stoppedAt: null,
    exitCode: null,
    exitSignal: null,
    error: '',
    portOwner: null,
    autoRestartCount: 0,
    logSeq: 0,
    stderrCount: 0,
    config: cloneConfig(config)
  };
}

function toSnapshot(inst) {
  const stats = inst.logBuffer.stats();
  return {
    instanceKey: inst.instanceKey,
    workspaceRoot: inst.workspaceRoot,
    workspaceName: inst.workspaceName,
    name: inst.name,
    source: inst.source,
    status: inst.status,
    pid: inst.pid,
    configuredPort: inst.configuredPort,
    actualPort: inst.actualPort,
    url: inst.url,
    startedAt: inst.startedAt,
    stoppedAt: inst.stoppedAt,
    exitCode: inst.exitCode,
    exitSignal: inst.exitSignal,
    error: inst.error,
    portOwner: inst.portOwner || null,
    autoRestartCount: inst.autoRestartCount || 0,
    logSeq: Math.max(0, stats.nextSeq - 1),
    stderrCount: stats.stderrCount,
    config: cloneConfig(inst.config)
  };
}

function extractUrlPort(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10);
      return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
    }
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

function resolvePreviewUrlTemplate(templateUrl, configuredPort, actualPort) {
  if (!templateUrl) return '';
  if (
    !Number.isInteger(configuredPort) ||
    !Number.isInteger(actualPort) ||
    configuredPort === actualPort
  ) {
    return templateUrl;
  }
  try {
    const parsed = new URL(templateUrl);
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : (parsed.protocol === 'https:' ? 443 : (parsed.protocol === 'http:' ? 80 : null));
    if (effectivePort === configuredPort) {
      parsed.port = String(actualPort);
      return parsed.toString();
    }
  } catch {
    // 模板 URL 解析失败时原样保留
  }
  return templateUrl;
}

function compareInstances(a, b) {
  return (
    a.workspaceName.localeCompare(b.workspaceName) ||
    a.workspaceRoot.localeCompare(b.workspaceRoot) ||
    a.name.localeCompare(b.name)
  );
}

/**
 * 创建跨工作区开发服务器守护引擎实例
 */
export function createServerSupervisor(options = {}) {
  const dataDir = options?.dataDir;
  const getSettings = typeof options?.getSettings === 'function'
    ? options.getSettings
    : () => loadSettings({ dataDir });
  const onEvent = typeof options?.onEvent === 'function' ? options.onEvent : null;
  const logThrottleMs = Number.isFinite(Number(options?.logThrottleMs)) && Number(options.logThrottleMs) >= 0
    ? Number(options.logThrottleMs)
    : 150;
  const graceMs = Number.isFinite(Number(options?.graceMs)) && Number(options.graceMs) >= 0
    ? Number(options.graceMs)
    : 3000;

  const findPortOwnerFn = typeof options?.findPortOwnerFn === 'function'
    ? options.findPortOwnerFn
    : findPortOwner;
  const killPortOwnerFn = typeof options?.killPortOwnerFn === 'function'
    ? options.killPortOwnerFn
    : killPortOwner;

  const instances = new Map();
  const instanceLocks = new Map();
  const pendingLogEvents = new Map();
  const logEventTimers = new Map();
  let disposed = false;

  function clearAutoRestartTimer(inst) {
    if (inst?.autoRestartTimer) {
      clearTimeout(inst.autoRestartTimer);
      inst.autoRestartTimer = null;
    }
  }

  async function safeFindPortOwner(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    try {
      return await findPortOwnerFn(port);
    } catch {
      return null;
    }
  }

  function safeEmit(evt) {
    if (!onEvent) return;
    try {
      onEvent(evt);
    } catch {
      // 事件回调异常不得影响守护引擎主流程
    }
  }

  function flushLogEvents(instanceKey) {
    const timer = logEventTimers.get(instanceKey);
    if (timer) {
      clearTimeout(timer);
      logEventTimers.delete(instanceKey);
    }
    const batch = pendingLogEvents.get(instanceKey);
    if (!batch || batch.lines.length === 0) {
      pendingLogEvents.delete(instanceKey);
      return;
    }
    pendingLogEvents.delete(instanceKey);
    const stats = batch.inst.logBuffer.stats();
    safeEmit({
      type: 'server-logs',
      instanceKey,
      workspaceKey: batch.inst.workspaceKey,
      workspaceRoot: batch.inst.workspaceRoot,
      name: batch.inst.name,
      lines: batch.lines,
      nextSeq: stats.nextSeq,
      stderrCount: stats.stderrCount
    });
  }

  function queueLogEvents(inst, newLines) {
    if (!onEvent || !Array.isArray(newLines) || newLines.length === 0) return;
    const key = inst.instanceKey;
    let batch = pendingLogEvents.get(key);
    if (!batch) {
      batch = { inst, lines: [] };
      pendingLogEvents.set(key, batch);
    }
    batch.lines.push(...newLines);

    if (logThrottleMs === 0) {
      flushLogEvents(key);
      return;
    }
    if (!logEventTimers.has(key)) {
      const timer = setTimeout(() => flushLogEvents(key), logThrottleMs);
      if (typeof timer.unref === 'function') timer.unref();
      logEventTimers.set(key, timer);
    }
  }

  function emitState(inst) {
    flushLogEvents(inst.instanceKey);
    safeEmit({
      type: 'server-state',
      instanceKey: inst.instanceKey,
      workspaceKey: inst.workspaceKey,
      workspaceRoot: inst.workspaceRoot,
      name: inst.name,
      server: toSnapshot(inst)
    });
  }

  async function withInstanceLock(instanceKey, fn) {
    const prev = instanceLocks.get(instanceKey) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const queued = prev.catch(() => {}).then(() => current);
    instanceLocks.set(instanceKey, queued);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (instanceLocks.get(instanceKey) === queued) {
        instanceLocks.delete(instanceKey);
      }
    }
  }

  function getConfiguredMaxLogLines() {
    try {
      const val = Number(getSettings()?.modules?.devServers?.maxLogLines);
      return Number.isInteger(val) && val >= 100 && val <= 5000 ? val : 1000;
    } catch {
      return 1000;
    }
  }

  function getConfiguredReadyTimeoutSec(overrideSec) {
    if (Number.isFinite(Number(overrideSec)) && Number(overrideSec) > 0) {
      return Number(overrideSec);
    }
    try {
      const val = Number(getSettings()?.modules?.devServers?.readyTimeoutSec);
      return Number.isFinite(val) && val >= 1 ? val : 30;
    } catch {
      return 30;
    }
  }

  function ensureInstance(workspaceRoot, workspaceKey, config) {
    const key = `${workspaceKey}::${config.name}`;
    let inst = instances.get(key);
    if (!inst) {
      inst = {
        instanceKey: key,
        workspaceRoot,
        workspaceName: basename(workspaceRoot) || workspaceRoot,
        workspaceKey,
        name: config.name,
        source: config.source || 'launch.json',
        status: 'stopped',
        pid: null,
        configuredPort: Number.isInteger(config.port) ? config.port : null,
        actualPort: null,
        url: '',
        startedAt: null,
        stoppedAt: null,
        exitCode: null,
        exitSignal: null,
        error: '',
        portOwner: null,
        autoRestartCount: 0,
        autoRestartTimer: null,
        config: cloneConfig(config),
        logBuffer: createLogBuffer(getConfiguredMaxLogLines()),
        child: null,
        runId: 0,
        manualStop: false,
        stopTimers: null,
        cleanupTimers: null,
        readyPromise: null,
        resolveReady: null,
        closePromise: null
      };
      instances.set(key, inst);
    } else {
      inst.workspaceRoot = workspaceRoot;
      inst.workspaceName = basename(workspaceRoot) || workspaceRoot;
      inst.source = config.source || inst.source;
      inst.config = cloneConfig(config);
      if (inst.status === 'stopped' || inst.status === 'crashed') {
        inst.configuredPort = Number.isInteger(config.port) ? config.port : null;
      }
    }
    return inst;
  }

  async function waitPortRelease(port, maxWaitMs = 500) {
    if (!Number.isInteger(port)) return;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (await isPortFree(port)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async function stopInstanceLocked(inst) {
    const hadAutoRestart = Boolean(inst.autoRestartTimer);
    clearAutoRestartTimer(inst);
    inst.autoRestartCount = 0;
    inst.portOwner = null;

    if (inst.status === 'attached') {
      inst.status = 'stopped';
      inst.pid = null;
      inst.actualPort = null;
      inst.url = '';
      inst.stoppedAt = Date.now();
      inst.error = '';
      emitState(inst);
      return true;
    }

    if (!inst.child && (!inst.pid || !isPidAlive(inst.pid))) {
      if (inst.status === 'starting' || inst.status === 'running' || inst.status === 'stopping' || hadAutoRestart) {
        inst.manualStop = true;
        inst.status = 'stopped';
        inst.pid = null;
        inst.actualPort = null;
        inst.url = '';
        inst.error = '';
        inst.stoppedAt = inst.stoppedAt || Date.now();
        if (inst.cleanupTimers) {
          inst.cleanupTimers();
          inst.cleanupTimers = null;
        }
        inst.stopTimers = null;
        if (inst.resolveReady) {
          inst.resolveReady(false);
        }
        emitState(inst);
        return hadAutoRestart;
      }
      return false;
    }

    const pid = inst.pid || inst.child?.pid;
    const portToRelease = inst.actualPort;
    inst.manualStop = true;
    inst.status = 'stopping';
    if (inst.stopTimers) {
      inst.stopTimers();
      inst.stopTimers = null;
    }
    emitState(inst);

    if (pid) {
      await killProcessTree(pid, { graceMs });
    }
    if (inst.closePromise) {
      await Promise.race([
        inst.closePromise,
        new Promise((r) => setTimeout(r, 1500))
      ]);
    }
    if (portToRelease) {
      await waitPortRelease(portToRelease, 500);
    }

    inst.child = null;
    inst.pid = null;
    inst.actualPort = null;
    inst.url = '';
    inst.status = 'stopped';
    inst.stoppedAt = inst.stoppedAt || Date.now();
    inst.error = '';
    if (inst.cleanupTimers) {
      inst.cleanupTimers();
      inst.cleanupTimers = null;
    }
    inst.stopTimers = null;
    if (inst.resolveReady) {
      inst.resolveReady(false);
    }
    emitState(inst);
    return true;
  }

  function attachChildLifecycle(inst, child, myRunId, timeoutMs) {
    let settledReady = false;
    let pollTimer = null;
    let readyTimer = null;
    let probeInFlight = false;
    let activeProbeController = null;
    const streamCleanups = [];

    const stopTimers = () => {
      if (readyTimer) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (activeProbeController) {
        try {
          activeProbeController.abort();
        } catch {
          // 忽略中止异常
        }
        activeProbeController = null;
      }
    };

    const resolveReady = (ok) => {
      if (settledReady) return;
      settledReady = true;
      stopTimers();
      if (inst.resolveReady === resolveReady) {
        inst.resolveReady = null;
      }
      resolveReadyPromise({
        ready: Boolean(ok),
        snapshot: toSnapshot(inst)
      });
    };

    let resolveReadyPromise;
    const readyPromise = new Promise((resolve) => {
      resolveReadyPromise = resolve;
    });
    inst.readyPromise = readyPromise;
    inst.resolveReady = resolveReady;

    const cleanupTimers = () => {
      stopTimers();
      for (const fn of streamCleanups) {
        try {
          fn();
        } catch {
          // 忽略清理异常
        }
      }
    };
    inst.stopTimers = stopTimers;
    inst.cleanupTimers = cleanupTimers;

    const readyCheck = inst.config?.readyCheck || null;
    const hasReadyCheck = Boolean(
      readyCheck && (readyCheck.type === 'http' || readyCheck.type === 'logRegex')
    );
    let readyRegex = null;
    if (readyCheck?.type === 'logRegex') {
      try {
        readyRegex = new RegExp(readyCheck.pattern);
      } catch {
        readyRegex = null;
      }
    }

    const handlePushedLines = (lines) => {
      if (!lines || lines.length === 0) return;
      queueLogEvents(inst, lines);
      if (inst.runId !== myRunId) return;
      if (inst.status !== 'starting' && inst.status !== 'running') return;

      if (!(inst.status === 'running' && inst.url)) {
        for (const line of lines) {
          const extracted = extractLocalUrl(line.text);
          if (!extracted) continue;
          const prevPort = inst.actualPort;
          const prevUrl = inst.url;
          if (!inst.actualPort || inst.configuredPort === null) {
            inst.actualPort = extracted.port;
          }
          inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort) || extracted.url;
          if (!hasReadyCheck) {
            if (inst.status === 'starting') {
              inst.status = 'running';
              emitState(inst);
              resolveReady(true);
            } else {
              emitState(inst);
            }
          } else if (inst.actualPort !== prevPort || inst.url !== prevUrl) {
            emitState(inst);
          }
          break;
        }
      }

      if (readyCheck?.type === 'logRegex' && readyRegex && inst.status === 'starting') {
        for (const line of lines) {
          if (readyRegex.test(line.text)) {
            if (!inst.url && inst.actualPort) {
              inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort)
                || `http://localhost:${inst.actualPort}`;
            }
            inst.status = 'running';
            inst.error = '';
            emitState(inst);
            resolveReady(true);
            break;
          }
        }
      }
    };

    const bindStream = (readable, streamName) => {
      if (!readable) return () => {};
      const decoder = new StringDecoder('utf8');
      let pending = '';
      let microTimer = null;
      let cleaned = false;

      const flushPending = () => {
        if (microTimer) {
          clearTimeout(microTimer);
          microTimer = null;
        }
        if (inst.runId !== myRunId) {
          pending = '';
          return;
        }
        if (!pending) return;
        const text = pending;
        pending = '';
        const pushed = inst.logBuffer.push(streamName, text);
        handlePushedLines(pushed);
      };

      const onData = (chunk) => {
        if (inst.runId !== myRunId) return;
        const decoded = typeof chunk === 'string' ? chunk : decoder.write(chunk);
        if (!decoded) return;
        pending += decoded;
        const lastNewline = pending.lastIndexOf('\n');
        if (lastNewline !== -1) {
          if (microTimer) {
            clearTimeout(microTimer);
            microTimer = null;
          }
          const completePart = pending.slice(0, lastNewline + 1);
          pending = pending.slice(lastNewline + 1);
          const pushed = inst.logBuffer.push(streamName, completePart);
          handlePushedLines(pushed);
        }
        if (pending && !microTimer) {
          microTimer = setTimeout(flushPending, 40);
          if (typeof microTimer.unref === 'function') microTimer.unref();
        }
      };

      const onEnd = () => {
        if (inst.runId !== myRunId) return;
        const tail = decoder.end();
        if (tail) pending += tail;
        flushPending();
      };

      readable.on('data', onData);
      readable.once('end', onEnd);

      return () => {
        if (cleaned) return;
        cleaned = true;
        readable.off('data', onData);
        readable.off('end', onEnd);
        if (microTimer) {
          clearTimeout(microTimer);
          microTimer = null;
        }
        if (inst.runId === myRunId) {
          const tail = decoder.end();
          if (tail) pending += tail;
          flushPending();
        } else {
          pending = '';
        }
      };
    };

    const flushStdout = bindStream(child.stdout, 'stdout');
    const flushStderr = bindStream(child.stderr, 'stderr');
    streamCleanups.push(flushStdout, flushStderr);

    if (readyCheck?.type === 'http') {
      const checkHttpReady = async () => {
        if (probeInFlight || inst.runId !== myRunId || inst.status !== 'starting') return;
        if (!Number.isInteger(inst.actualPort)) return;
        probeInFlight = true;
        let controller = null;
        try {
          if (!inst.url) {
            const listening = await isPortListening(inst.actualPort, 150);
            if (listening && inst.runId === myRunId && !inst.url) {
              inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort)
                || `http://localhost:${inst.actualPort}`;
              emitState(inst);
            }
          }
          if (inst.runId !== myRunId || inst.status !== 'starting' || settledReady) return;
          controller = new AbortController();
          activeProbeController = controller;
          const targetUrl = `http://127.0.0.1:${inst.actualPort}${readyCheck.path}`;
          const resp = await fetch(targetUrl, {
            method: 'GET',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1500)])
          });
          try {
            await resp.body?.cancel?.();
          } catch {
            // 忽略响应体取消异常
          }
          const [minStatus, maxStatus] = Array.isArray(readyCheck.expectStatus)
            ? readyCheck.expectStatus
            : [200, 299];
          if (
            resp.status >= minStatus &&
            resp.status <= maxStatus &&
            inst.runId === myRunId &&
            inst.status === 'starting'
          ) {
            if (!inst.url) {
              inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort)
                || `http://localhost:${inst.actualPort}`;
            }
            inst.status = 'running';
            inst.error = '';
            emitState(inst);
            resolveReady(true);
          }
        } catch {
          // HTTP 就绪探针未就绪或请求超时，等待下个周期重试
        } finally {
          if (controller && activeProbeController === controller) {
            activeProbeController = null;
          }
          probeInFlight = false;
        }
      };
      pollTimer = setInterval(checkHttpReady, 250);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    } else if (hasReadyCheck) {
      // logRegex 等就绪探针模式下，端口监听仅用于回填预览 URL 兜底，不提前标记为 running
      const backfillUrlFromPort = async () => {
        if (probeInFlight || inst.runId !== myRunId || inst.status !== 'starting') return;
        if (!Number.isInteger(inst.actualPort) || inst.url) return;
        probeInFlight = true;
        try {
          const alive = await isPortListening(inst.actualPort, 150);
          if (alive && inst.runId === myRunId && !inst.url) {
            inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort)
              || `http://localhost:${inst.actualPort}`;
            emitState(inst);
          }
        } finally {
          probeInFlight = false;
        }
      };
      pollTimer = setInterval(backfillUrlFromPort, 250);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    } else if (Number.isInteger(inst.actualPort)) {
      const checkPort = async () => {
        if (probeInFlight || inst.runId !== myRunId || inst.status !== 'starting') return;
        probeInFlight = true;
        try {
          const alive = await isPortListening(inst.actualPort, 200);
          if (alive && inst.runId === myRunId && inst.status === 'starting') {
            if (!inst.url) {
              inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort)
                || `http://localhost:${inst.actualPort}`;
            }
            inst.status = 'running';
            inst.error = '';
            emitState(inst);
            resolveReady(true);
          }
        } finally {
          probeInFlight = false;
        }
      };
      pollTimer = setInterval(checkPort, 250);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    }

    readyTimer = setTimeout(() => {
      if (inst.runId !== myRunId || inst.status !== 'starting') return;
      if (hasReadyCheck) {
        inst.error = `就绪探针超时（${Math.round(timeoutMs / 1000)}s）`;
        emitState(inst);
        resolveReady(false);
        return;
      }
      if (inst.pid && isPidAlive(inst.pid)) {
        if (!inst.url && inst.config.url) {
          inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort);
        }
        inst.status = 'running';
        emitState(inst);
        resolveReady(false);
      } else {
        resolveReady(false);
      }
    }, timeoutMs);
    if (typeof readyTimer.unref === 'function') readyTimer.unref();

    let spawnErrorMessage = '';
    child.once('error', (err) => {
      if (inst.runId !== myRunId) return;
      spawnErrorMessage = err?.message || '子进程启动失败';
      const pushed = inst.logBuffer.push('stderr', `${spawnErrorMessage}\n`);
      queueLogEvents(inst, pushed);
      if (!inst.manualStop && inst.status === 'starting') {
        cleanupTimers();
        inst.child = null;
        inst.pid = null;
        inst.stoppedAt = Date.now();
        inst.status = 'crashed';
        inst.error = spawnErrorMessage;
        emitState(inst);
        resolveReady(false);
      }
    });

    inst.closePromise = new Promise((resolveClose) => {
      child.once('close', (code, signal) => {
        flushStdout();
        flushStderr();
        cleanupTimers();

        if (inst.runId === myRunId) {
          inst.child = null;
          inst.pid = null;
          inst.stoppedAt = Date.now();
          inst.exitCode = code ?? null;
          inst.exitSignal = signal ?? null;

          const autoRestartCfg = inst.config?.autoRestart;
          const maxRetries = autoRestartCfg?.maxRetries ?? 3;
          const canAutoRestart = Boolean(
            !disposed &&
            !inst.manualStop &&
            code !== 0 &&
            autoRestartCfg?.enabled
          );

          if (inst.manualStop || code === 0) {
            inst.status = 'stopped';
            inst.actualPort = null;
            inst.url = '';
            inst.error = '';
            inst.autoRestartCount = 0;
            emitState(inst);
            resolveReady(false);
          } else if (canAutoRestart && inst.autoRestartCount < maxRetries) {
            const retryAttempt = inst.autoRestartCount;
            const backoffMs = autoRestartCfg.backoffMs ?? 1000;
            const maxBackoffMs = autoRestartCfg.maxBackoffMs ?? 30000;
            const delayMs = Math.min(maxBackoffMs, backoffMs * Math.pow(2, retryAttempt));
            inst.autoRestartCount += 1;
            inst.status = 'starting';
            inst.actualPort = null;
            inst.url = '';
            inst.error = `进程异常退出（退出码：${code ?? 'null'}），将在 ${delayMs}ms 后自动重启（第 ${inst.autoRestartCount}/${maxRetries} 次）`;
            inst.readyPromise = null;
            inst.resolveReady = null;
            emitState(inst);
            resolveReady(false);

            clearAutoRestartTimer(inst);
            const scheduledRunId = myRunId;
            inst.autoRestartTimer = setTimeout(() => {
              inst.autoRestartTimer = null;
              if (disposed || inst.manualStop || inst.runId !== scheduledRunId) return;
              startServer(inst.workspaceRoot, inst.name, {
                waitForReady: false,
                _isAutoRestart: true,
                _expectedRunId: scheduledRunId
              }).catch((err) => {
                if (disposed || inst.manualStop || inst.runId !== scheduledRunId) return;
                inst.status = 'crashed';
                const tail5 = inst.logBuffer.query({ tail: 5 }).map((l) => l.text).filter(Boolean);
                const baseErr = err?.message || '自动重启失败';
                inst.error = tail5.length > 0 ? `${baseErr}\n最近日志：\n${tail5.join('\n')}` : baseErr;
                emitState(inst);
              });
            }, delayMs);
            if (typeof inst.autoRestartTimer.unref === 'function') {
              inst.autoRestartTimer.unref();
            }
          } else {
            inst.status = 'crashed';
            const stats = inst.logBuffer.stats();
            if (autoRestartCfg?.enabled) {
              const tailLines = inst.logBuffer.query({ tail: 5 }).map((l) => l.text).filter(Boolean);
              const prefix = `自动重启已达上限（${maxRetries} 次），进程异常退出（退出码：${code ?? 'null'}，信号：${signal ?? 'none'}）`;
              inst.error = tailLines.length > 0
                ? `${prefix}\n最近日志：\n${tailLines.join('\n')}`
                : prefix;
            } else {
              const lastOut = inst.logBuffer.query({ tail: 1 })[0]?.text || '';
              inst.error = stats.lastErrorLine
                || spawnErrorMessage
                || lastOut
                || `进程异常退出（退出码：${code ?? 'null'}，信号：${signal ?? 'none'}）`;
            }
            emitState(inst);
            resolveReady(false);
          }
        }
        resolveClose();
      });
    });

    return readyPromise;
  }

  /**
   * 获取指定工作区的开发服务器运行态、自动探测候选与其他工作区运行中实例
   */
  async function listWorkspace(workspaceRoot, listOptions = {}) {
    const includeDetected = Boolean(listOptions?.includeDetected);
    const {
      workspaceRoot: normRoot,
      workspaceKey,
      configs,
      groups,
      groupSources
    } = loadWorkspaceServerConfigs(workspaceRoot, { dataDir });

    const servers = [];
    const seenNames = new Set();
    for (const cfg of configs) {
      seenNames.add(cfg.name);
      const existing = instances.get(`${workspaceKey}::${cfg.name}`);
      if (existing) {
        existing.workspaceRoot = normRoot;
        existing.workspaceName = basename(normRoot) || normRoot;
        existing.source = cfg.source || existing.source;
        existing.config = cloneConfig(cfg);
        if (existing.status === 'stopped' || existing.status === 'crashed') {
          existing.configuredPort = Number.isInteger(cfg.port) ? cfg.port : null;
        }
        servers.push(toSnapshot(existing));
      } else {
        servers.push(buildStoppedSnapshot(normRoot, workspaceKey, cfg));
      }
    }

    // 保留虽已从磁盘删除配置但进程仍在活跃态的托管实例，避免失联
    for (const inst of instances.values()) {
      if (inst.workspaceKey !== workspaceKey) continue;
      if (seenNames.has(inst.name)) continue;
      if (ACTIVE_DISPLAY_STATUSES.has(inst.status)) {
        servers.push(toSnapshot(inst));
      }
    }

    const detected = includeDetected
      ? detectWorkspaceServers(normRoot, { existingNames: seenNames })
      : [];

    const otherRunning = [];
    for (const inst of instances.values()) {
      if (inst.workspaceKey === workspaceKey) continue;
      if (ACTIVE_DISPLAY_STATUSES.has(inst.status)) {
        otherRunning.push(toSnapshot(inst));
      }
    }
    otherRunning.sort(compareInstances);

    return {
      workspaceRoot: normRoot,
      workspaceKey,
      servers,
      detected,
      otherRunning,
      groups: groups || {},
      groupSources: groupSources || {}
    };
  }

  /**
   * 列出所有工作区非 stopped 状态的实例快照
   */
  function listAllRunning() {
    const active = [];
    for (const inst of instances.values()) {
      if (inst.status !== 'stopped') {
        active.push(toSnapshot(inst));
      }
    }
    active.sort(compareInstances);
    return active;
  }

  /**
   * 启动（或重启）指定名称的开发服务器
   */
  async function startServer(workspaceRoot, name, startOptions = {}) {
    const serverName = typeof name === 'string' ? name.trim() : '';
    const {
      restart = false,
      waitForReady = true,
      timeoutSec,
      env: rawEphemeralEnv,
      _isAutoRestart = false,
      _expectedRunId
    } = startOptions || {};
    const ephemeralEnv = sanitizeEphemeralEnv(rawEphemeralEnv);

    const {
      workspaceRoot: normRoot,
      workspaceKey,
      configs
    } = loadWorkspaceServerConfigs(workspaceRoot, { dataDir });

    const config = configs.find((item) => item.name === serverName);
    if (!config) {
      throw createCodedError(`未找到名为“${serverName}”的开发服务器配置`, 'SERVER_NOT_FOUND', { name: serverName });
    }

    if (Array.isArray(config.dependsOn) && config.dependsOn.length > 0) {
      const configNames = new Set(configs.map((c) => c.name));
      for (const dep of config.dependsOn) {
        if (!configNames.has(dep)) {
          throw createCodedError(
            `服务 "${config.name}" 依赖的未知服务 "${dep}" 不存在`,
            'DEPENDENCY_UNKNOWN',
            { server: config.name, dependency: dep }
          );
        }
      }
    }

    const instanceKey = `${workspaceKey}::${config.name}`;
    let pendingReadyPromise = null;
    let instRef = null;

    const immediateResult = await withInstanceLock(instanceKey, async () => {
      const inst = ensureInstance(normRoot, workspaceKey, config);
      instRef = inst;

      const checkStartAborted = () => {
        if (_isAutoRestart) {
          if (disposed || inst.manualStop || (_expectedRunId !== undefined && inst.runId !== _expectedRunId)) {
            return {
              server: toSnapshot(inst),
              ready: false,
              url: inst.url,
              recentLogs: inst.logBuffer.query({ tail: 30 })
            };
          }
          return null;
        }
        if (disposed) {
          throw createCodedError('开发服务器守护引擎已销毁', 'SUPERVISOR_DISPOSED');
        }
        return null;
      };

      const entryAbort = checkStartAborted();
      if (entryAbort) return entryAbort;

      if (!_isAutoRestart) {
        clearAutoRestartTimer(inst);
        inst.autoRestartCount = 0;
        inst.portOwner = null;
      }

      if (!restart && !_isAutoRestart && (inst.status === 'running' || inst.status === 'attached')) {
        return {
          server: toSnapshot(inst),
          ready: true,
          url: inst.url,
          recentLogs: inst.logBuffer.query({ tail: 30 })
        };
      }

      if (!restart && !_isAutoRestart && inst.status === 'starting' && inst.child && inst.readyPromise) {
        pendingReadyPromise = inst.readyPromise;
        return null;
      }

      if (restart && (inst.child || inst.autoRestartTimer || ACTIVE_DISPLAY_STATUSES.has(inst.status))) {
        await stopInstanceLocked(inst);
        const postStopAbort = checkStartAborted();
        if (postStopAbort) return postStopAbort;
      }

      // 外部附着模式：仅配置 url、无 runtimeExecutable，探测可达后置 attached
      if (!config.runtimeExecutable && config.url) {
        const probePort = Number.isInteger(config.port) ? config.port : extractUrlPort(config.url);
        const reachable = probePort ? await isPortListening(probePort, 500) : false;
        const postAttachProbeAbort = checkStartAborted();
        if (postAttachProbeAbort) return postAttachProbeAbort;
        if (!reachable) {
          inst.status = 'stopped';
          inst.pid = null;
          inst.actualPort = null;
          inst.url = '';
          inst.error = `外部附着地址不可达：${config.url}`;
          emitState(inst);
          throw createCodedError(inst.error, 'ATTACHED_UNREACHABLE', { url: config.url });
        }
        inst.status = 'attached';
        inst.pid = null;
        inst.configuredPort = Number.isInteger(config.port) ? config.port : probePort;
        inst.actualPort = probePort;
        inst.url = config.url;
        inst.startedAt = Date.now();
        inst.stoppedAt = null;
        inst.exitCode = null;
        inst.exitSignal = null;
        inst.error = '';
        emitState(inst);
        return {
          server: toSnapshot(inst),
          ready: true,
          url: inst.url,
          recentLogs: inst.logBuffer.query({ tail: 30 })
        };
      }

      // 托管进程模式：校验安全 cwd 与端口分配
      const safeCwd = resolveSafeCwd(normRoot, config.cwd || '');
      let cwdStat;
      try {
        cwdStat = statSync(safeCwd);
      } catch {
        cwdStat = null;
      }
      if (!cwdStat || !cwdStat.isDirectory()) {
        throw createCodedError(`工作目录不存在或不是有效目录：${safeCwd}`, 'INVALID_CWD', { cwd: safeCwd });
      }

      const configuredPort = Number.isInteger(config.port) ? config.port : null;
      let actualPort = configuredPort;
      let spawnArgs = [...(config.runtimeArgs || [])];
      const mergedConfigEnv = { ...(config.env || {}), ...ephemeralEnv };
      const spawnEnv = { ...process.env, ...mergedConfigEnv };
      if (process.env.ComSpec) {
        for (const key of Object.keys(spawnEnv)) {
          if (key.toLowerCase() === 'comspec') {
            delete spawnEnv[key];
          }
        }
        spawnEnv.ComSpec = process.env.ComSpec;
      }

      const setSpawnPort = (portValue) => {
        for (const key of Object.keys(spawnEnv)) {
          if (key.toLowerCase() === 'port') {
            delete spawnEnv[key];
          }
        }
        spawnEnv.PORT = String(portValue);
      };

      if (configuredPort !== null) {
        const free = await isPortFree(configuredPort);
        const postFreeAbort = checkStartAborted();
        if (postFreeAbort) return postFreeAbort;
        if (free) {
          const explicitPortKeys = Object.keys(mergedConfigEnv).filter(
            (key) => key.toLowerCase() === 'port' && mergedConfigEnv[key] !== undefined
          );
          if (explicitPortKeys.length === 0) {
            setSpawnPort(configuredPort);
          } else {
            const explicitSet = new Set(explicitPortKeys);
            for (const key of Object.keys(spawnEnv)) {
              if (key.toLowerCase() === 'port' && !explicitSet.has(key)) {
                delete spawnEnv[key];
              }
            }
          }
        } else if (config.autoPort !== false) {
          const candidate = await findFreePort(configuredPort + 1, 50);
          const postCandidateAbort = checkStartAborted();
          if (postCandidateAbort) return postCandidateAbort;
          if (!candidate) {
            const portOwner = await safeFindPortOwner(configuredPort);
            const postOwnerAbort = checkStartAborted();
            if (postOwnerAbort) return postOwnerAbort;
            inst.status = 'stopped';
            inst.portOwner = portOwner;
            inst.error = `端口 ${configuredPort} 及后续 50 个端口均已被占用`;
            emitState(inst);
            throw createCodedError(inst.error, 'PORT_IN_USE', { port: configuredPort, portOwner });
          }
          actualPort = candidate;
          setSpawnPort(actualPort);
          spawnArgs = rewritePortInArgs(spawnArgs, configuredPort, actualPort);
        } else {
          const portOwner = await safeFindPortOwner(configuredPort);
          const postOwnerAbort = checkStartAborted();
          if (postOwnerAbort) return postOwnerAbort;
          inst.status = 'stopped';
          inst.portOwner = portOwner;
          inst.error = portOwner
            ? `端口 ${configuredPort} 已被进程 ${portOwner.processName || '未知'} (PID ${portOwner.pid}) 占用`
            : `端口 ${configuredPort} 已被占用`;
          emitState(inst);
          throw createCodedError(`端口 ${configuredPort} 已被占用，且未开启自动顺延端口`, 'PORT_IN_USE', {
            port: configuredPort,
            portOwner
          });
        }
      }

      const preSpawnAbort = checkStartAborted();
      if (preSpawnAbort) return preSpawnAbort;

      const spec = buildSafeSpawnSpec(config.runtimeExecutable, spawnArgs, {
        cwd: safeCwd,
        env: spawnEnv
      });

      const myRunId = (inst.runId || 0) + 1;
      inst.runId = myRunId;
      inst.manualStop = false;
      inst.status = 'starting';
      inst.pid = null;
      inst.configuredPort = configuredPort;
      inst.actualPort = actualPort;
      inst.url = '';
      inst.startedAt = Date.now();
      inst.stoppedAt = null;
      inst.exitCode = null;
      inst.exitSignal = null;
      inst.error = '';
      inst.portOwner = null;
      inst.logBuffer.setMaxLines(getConfiguredMaxLogLines());
      if (_isAutoRestart) {
        const pushed = inst.logBuffer.push(
          'system',
          `[autoRestart] 正在执行第 ${inst.autoRestartCount} 次自动重启...\n`
        );
        queueLogEvents(inst, pushed);
      } else {
        inst.logBuffer.clear();
      }

      let child;
      try {
        child = spawn(spec.command, spec.args, {
          ...spec.options,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        inst.status = 'crashed';
        inst.child = null;
        inst.pid = null;
        inst.stoppedAt = Date.now();
        inst.error = err?.message || '子进程启动失败';
        emitState(inst);
        throw err;
      }
      inst.child = child;
      inst.pid = child.pid ?? null;

      const effectiveTimeoutSec = timeoutSec !== undefined ? timeoutSec : config.readyCheck?.timeoutSec;
      const timeoutMs = Math.max(1000, Math.round(getConfiguredReadyTimeoutSec(effectiveTimeoutSec) * 1000));
      pendingReadyPromise = attachChildLifecycle(inst, child, myRunId, timeoutMs);
      emitState(inst);
      return null;
    });

    if (immediateResult) {
      return immediateResult;
    }

    if (!waitForReady) {
      return {
        server: toSnapshot(instRef),
        ready: instRef.status === 'running',
        url: instRef.url,
        recentLogs: instRef.logBuffer.query({ tail: 30 })
      };
    }

    const outcome = await pendingReadyPromise;
    const snapshot = outcome?.snapshot || toSnapshot(instRef);
    return {
      server: snapshot,
      ready: Boolean(outcome?.ready),
      url: snapshot.url,
      recentLogs: instRef.logBuffer.query({ tail: 30 })
    };
  }

  /**
   * 停止单个开发服务器并清理派生进程树
   */
  async function stopServer(workspaceRoot, name) {
    const serverName = typeof name === 'string' ? name.trim() : '';
    const normRoot = normalizeWorkspaceRoot(workspaceRoot);
    const workspaceKey = workspaceHash(normRoot);
    const instanceKey = `${workspaceKey}::${serverName}`;

    return withInstanceLock(instanceKey, async () => {
      const inst = instances.get(instanceKey);
      if (!inst) {
        let cfg = null;
        try {
          const loaded = loadWorkspaceServerConfigs(normRoot, { dataDir });
          cfg = loaded.configs.find((c) => c.name === serverName) || null;
        } catch {
          cfg = null;
        }
        return {
          stopped: false,
          server: cfg ? buildStoppedSnapshot(normRoot, workspaceKey, cfg) : null
        };
      }

      if (inst.status === 'stopped') {
        clearAutoRestartTimer(inst);
        inst.autoRestartCount = 0;
        return { stopped: false, server: toSnapshot(inst) };
      }

      if (inst.status === 'crashed') {
        clearAutoRestartTimer(inst);
        inst.autoRestartCount = 0;
        inst.status = 'stopped';
        inst.pid = null;
        inst.actualPort = null;
        inst.url = '';
        emitState(inst);
        return { stopped: false, server: toSnapshot(inst) };
      }

      const stopped = await stopInstanceLocked(inst);
      return { stopped, server: toSnapshot(inst) };
    });
  }

  /**
   * 停止指定工作区下全部运行中开发服务器
   */
  async function stopWorkspaceAll(workspaceRoot) {
    const normRoot = normalizeWorkspaceRoot(workspaceRoot);
    const workspaceKey = workspaceHash(normRoot);
    const targets = [];

    for (const inst of instances.values()) {
      if (
        inst.workspaceKey === workspaceKey &&
        (ACTIVE_DISPLAY_STATUSES.has(inst.status) || inst.autoRestartTimer)
      ) {
        targets.push(inst.name);
      }
    }

    const stopped = [];
    const results = await Promise.all(
      targets.map(async (serverName) => {
        const res = await stopServer(normRoot, serverName);
        if (res.stopped) stopped.push(serverName);
        return res;
      })
    );
    void results;

    const listed = await listWorkspace(normRoot);
    return {
      stopped,
      servers: listed.servers
    };
  }

  /**
   * 并行停止全部工作区所有活跃托管服务（Sidecar 退出清理）
   */
  async function stopAll() {
    for (const key of [...logEventTimers.keys()]) {
      flushLogEvents(key);
    }
    const targetMap = new Map();
    for (const inst of instances.values()) {
      if (ACTIVE_DISPLAY_STATUSES.has(inst.status) || inst.child || inst.autoRestartTimer) {
        targetMap.set(inst.instanceKey, {
          workspaceRoot: inst.workspaceRoot,
          name: inst.name,
          instanceKey: inst.instanceKey
        });
      } else {
        clearAutoRestartTimer(inst);
      }
    }
    for (const key of instanceLocks.keys()) {
      const inst = instances.get(key);
      if (inst && !targetMap.has(key)) {
        targetMap.set(key, {
          workspaceRoot: inst.workspaceRoot,
          name: inst.name,
          instanceKey: key
        });
      }
    }

    const stopped = [];
    await Promise.allSettled(
      [...targetMap.values()].map(async (item) => {
        const res = await stopServer(item.workspaceRoot, item.name);
        if (res.stopped) stopped.push(item.instanceKey);
      })
    );
    while (instanceLocks.size > 0) {
      await Promise.allSettled([...instanceLocks.values()]);
      if (!disposed) break;
    }
    for (const key of [...logEventTimers.keys()]) {
      flushLogEvents(key);
    }
    return { stopped };
  }

  /**
   * 查询指定服务日志（支持 sinceSeq 增量、tail 尾部条数、流类型与关键字过滤）
   */
  function getLogs(workspaceRoot, name, query = {}) {
    const serverName = typeof name === 'string' ? name.trim() : '';
    const normRoot = normalizeWorkspaceRoot(workspaceRoot);
    const workspaceKey = workspaceHash(normRoot);
    const inst = instances.get(`${workspaceKey}::${serverName}`);
    if (!inst) {
      return {
        name: serverName,
        status: 'stopped',
        actualPort: null,
        url: '',
        nextSeq: 1,
        totalBuffered: 0,
        lines: []
      };
    }
    const stats = inst.logBuffer.stats();
    const lines = inst.logBuffer.query(query);
    return {
      name: inst.name,
      status: inst.status,
      actualPort: inst.actualPort,
      url: inst.url,
      nextSeq: stats.nextSeq,
      totalBuffered: stats.totalBuffered,
      lines
    };
  }

  /**
   * 清空指定服务缓冲日志
   */
  function clearLogs(workspaceRoot, name) {
    const serverName = typeof name === 'string' ? name.trim() : '';
    const normRoot = normalizeWorkspaceRoot(workspaceRoot);
    const workspaceKey = workspaceHash(normRoot);
    const inst = instances.get(`${workspaceKey}::${serverName}`);
    if (!inst) {
      return { cleared: false };
    }
    inst.logBuffer.clear();
    emitState(inst);
    return { cleared: true };
  }

  /**
   * 是否存在处于活跃托管生命周期的服务（starting / running / stopping），attached 不计入
   */
  function hasRunningServers() {
    for (const inst of instances.values()) {
      if (ACTIVE_MANAGED_STATUSES.has(inst.status)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 按拓扑依赖顺序启动服务组（任一失败立即中止后续）
   */
  async function startGroup(params = {}, maybeGroup, maybeOpts) {
    const opts = typeof params === 'string'
      ? { workspaceRoot: params, group: maybeGroup, ...(maybeOpts || {}) }
      : (params || {});
    const workspaceRoot = opts.workspaceRoot;
    const groupName = typeof opts.group === 'string' ? opts.group.trim() : '';
    if (!groupName) {
      throw createCodedError('服务组名称 group 不能为空', 'INVALID_PARAMS');
    }

    const loaded = loadWorkspaceServerConfigs(workspaceRoot, { dataDir });
    const groups = loaded.groups || {};
    if (!Object.prototype.hasOwnProperty.call(groups, groupName)) {
      throw createCodedError(`未找到名为“${groupName}”的服务组配置`, 'GROUP_NOT_FOUND', {
        group: groupName
      });
    }

    const members = groups[groupName];
    const configsByName = new Map(loaded.configs.map((cfg) => [cfg.name, cfg]));
    const order = resolveDependencyOrder(configsByName, members);

    const started = [];
    for (let i = 0; i < order.length; i++) {
      const svcName = order[i];
      let failed = null;
      let res = null;
      try {
        res = await startServer(loaded.workspaceRoot, svcName, {
          restart: Boolean(opts.restart),
          waitForReady: true,
          timeoutSec: opts.timeoutSec,
          env: opts.env
        });
      } catch (err) {
        failed = {
          name: svcName,
          code: err?.code || 'START_FAILED',
          error: err?.message || '启动失败',
          ...(err?.portOwner ? { portOwner: err.portOwner } : {})
        };
      }

      if (!failed) {
        const status = res?.server?.status;
        const hasReadyProbe = Boolean(configsByName.get(svcName)?.readyCheck);
        const succeeded = Boolean(
          res?.ready ||
          status === 'attached' ||
          (!hasReadyProbe && status === 'running')
        );
        if (!succeeded) {
          const code = status === 'crashed' ? 'SERVER_CRASHED' : 'READY_TIMEOUT';
          const error = res?.server?.error || `服务 "${svcName}" 未在预期时间内就绪`;
          failed = { name: svcName, code, error };
        }
      }

      if (failed) {
        const remaining = order.slice(i + 1);
        const listed = await listWorkspace(loaded.workspaceRoot);
        return {
          ok: false,
          group: groupName,
          order,
          started,
          failed,
          remaining,
          servers: listed.servers
        };
      }

      started.push(svcName);
    }

    const listed = await listWorkspace(loaded.workspaceRoot);
    return {
      ok: true,
      group: groupName,
      order,
      started,
      failed: null,
      remaining: [],
      servers: listed.servers
    };
  }

  /**
   * 按拓扑逆序停止服务组内所有成员（含传递依赖）
   */
  async function stopGroup(params = {}, maybeGroup) {
    const opts = typeof params === 'string'
      ? { workspaceRoot: params, group: maybeGroup }
      : (params || {});
    const workspaceRoot = opts.workspaceRoot;
    const groupName = typeof opts.group === 'string' ? opts.group.trim() : '';
    if (!groupName) {
      throw createCodedError('服务组名称 group 不能为空', 'INVALID_PARAMS');
    }

    const loaded = loadWorkspaceServerConfigs(workspaceRoot, { dataDir });
    const groups = loaded.groups || {};
    if (!Object.prototype.hasOwnProperty.call(groups, groupName)) {
      throw createCodedError(`未找到名为“${groupName}”的服务组配置`, 'GROUP_NOT_FOUND', {
        group: groupName
      });
    }

    const members = groups[groupName];
    const configsByName = new Map(loaded.configs.map((cfg) => [cfg.name, cfg]));
    let stopOrder;
    try {
      stopOrder = [...resolveDependencyOrder(configsByName, members)].reverse();
    } catch {
      stopOrder = [...members].reverse();
    }

    const stopped = [];
    for (const svcName of stopOrder) {
      const res = await stopServer(loaded.workspaceRoot, svcName);
      if (res.stopped) stopped.push(svcName);
    }

    const listed = await listWorkspace(loaded.workspaceRoot);
    return {
      ok: true,
      group: groupName,
      stopped,
      order: stopOrder,
      servers: listed.servers
    };
  }

  /**
   * 异步诊断指定端口的当前监听占用者（Fail-Open）
   */
  async function diagnosePortConflict(port) {
    return safeFindPortOwner(port);
  }

  /**
   * 经安全确认后清理占端口进程并按需重启原服务
   */
  async function killPortOwnerAndRetry({
    workspaceRoot,
    name,
    port,
    pid,
    confirmPid,
    retryStart = true,
    waitForReady = true,
    timeoutSec,
    env
  } = {}) {
    const killRes = await killPortOwnerFn({
      port,
      pid,
      confirmPid,
      findPortOwnerFn,
      killProcessTreeFn: killProcessTree
    });
    if (!killRes?.ok) {
      return {
        ...killRes,
        retried: false
      };
    }

    await waitPortRelease(port, 1000);

    if (retryStart && workspaceRoot && typeof name === 'string' && name.trim()) {
      try {
        const startRes = await startServer(workspaceRoot, name.trim(), {
          waitForReady,
          timeoutSec,
          env
        });
        return {
          ok: true,
          killed: true,
          port,
          pid: killRes.pid,
          processName: killRes.processName || '',
          retried: true,
          server: startRes.server,
          ready: startRes.ready,
          url: startRes.url,
          recentLogs: startRes.recentLogs
        };
      } catch (err) {
        return {
          ok: false,
          killed: true,
          retried: true,
          port,
          pid: killRes.pid,
          processName: killRes.processName || '',
          code: err?.code || 'RETRY_START_FAILED',
          error: err?.message || '清理端口后重启服务失败',
          ...(err?.portOwner ? { portOwner: err.portOwner } : {})
        };
      }
    }

    return {
      ok: true,
      killed: true,
      port,
      pid: killRes.pid,
      processName: killRes.processName || '',
      retried: false
    };
  }

  /**
   * 销毁守护引擎，清理全部自动重启定时器并停止所有活跃子进程
   */
  async function dispose() {
    disposed = true;
    for (const inst of instances.values()) {
      clearAutoRestartTimer(inst);
      inst.manualStop = true;
    }
    return stopAll();
  }

  return {
    listWorkspace,
    listAllRunning,
    startServer,
    stopServer,
    stopWorkspaceAll,
    stopAll,
    startGroup,
    stopGroup,
    diagnosePortConflict,
    killPortOwnerAndRetry,
    dispose,
    getLogs,
    clearLogs,
    hasRunningServers
  };
}
