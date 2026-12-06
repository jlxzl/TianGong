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
  isPortFree,
  isPortListening,
  killProcessTree,
  rewritePortInArgs
} from './ports.mjs';

const ACTIVE_MANAGED_STATUSES = new Set(['starting', 'running', 'stopping']);
const ACTIVE_DISPLAY_STATUSES = new Set(['starting', 'running', 'stopping', 'attached']);
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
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
  return {
    ...config,
    runtimeArgs: Array.isArray(config?.runtimeArgs) ? [...config.runtimeArgs] : [],
    env: config?.env && typeof config.env === 'object' ? { ...config.env } : {}
  };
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

  const instances = new Map();
  const instanceLocks = new Map();
  const pendingLogEvents = new Map();
  const logEventTimers = new Map();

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
      if (inst.status === 'starting' || inst.status === 'running' || inst.status === 'stopping') {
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

    const handlePushedLines = (lines) => {
      if (!lines || lines.length === 0) return;
      queueLogEvents(inst, lines);
      if (inst.runId !== myRunId) return;
      if (inst.status !== 'starting' && inst.status !== 'running') return;
      if (inst.status === 'running' && inst.url) return;

      for (const line of lines) {
        const extracted = extractLocalUrl(line.text);
        if (!extracted) continue;
        if (!inst.actualPort || inst.configuredPort === null) {
          inst.actualPort = extracted.port;
        }
        inst.url = resolvePreviewUrlTemplate(inst.config.url, inst.configuredPort, inst.actualPort) || extracted.url;
        if (inst.status === 'starting') {
          inst.status = 'running';
          emitState(inst);
          resolveReady(true);
        } else {
          emitState(inst);
        }
        break;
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

    if (Number.isInteger(inst.actualPort)) {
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

          if (inst.manualStop) {
            inst.status = 'stopped';
            inst.actualPort = null;
            inst.url = '';
            inst.error = '';
          } else if (code === 0) {
            inst.status = 'stopped';
            inst.actualPort = null;
            inst.url = '';
            inst.error = '';
          } else {
            inst.status = 'crashed';
            const stats = inst.logBuffer.stats();
            const lastOut = inst.logBuffer.query({ tail: 1 })[0]?.text || '';
            inst.error = stats.lastErrorLine
              || spawnErrorMessage
              || lastOut
              || `进程异常退出（退出码：${code ?? 'null'}，信号：${signal ?? 'none'}）`;
          }
          emitState(inst);
          resolveReady(false);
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
      configs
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
      otherRunning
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
      env: rawEphemeralEnv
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

    const instanceKey = `${workspaceKey}::${config.name}`;
    let pendingReadyPromise = null;
    let instRef = null;

    const immediateResult = await withInstanceLock(instanceKey, async () => {
      const inst = ensureInstance(normRoot, workspaceKey, config);
      instRef = inst;

      if (!restart && (inst.status === 'running' || inst.status === 'attached')) {
        return {
          server: toSnapshot(inst),
          ready: true,
          url: inst.url,
          recentLogs: inst.logBuffer.query({ tail: 30 })
        };
      }

      if (!restart && inst.status === 'starting' && inst.readyPromise) {
        pendingReadyPromise = inst.readyPromise;
        return null;
      }

      if (restart && (inst.child || ACTIVE_DISPLAY_STATUSES.has(inst.status))) {
        await stopInstanceLocked(inst);
      }

      // 外部附着模式：仅配置 url、无 runtimeExecutable，探测可达后置 attached
      if (!config.runtimeExecutable && config.url) {
        const probePort = Number.isInteger(config.port) ? config.port : extractUrlPort(config.url);
        const reachable = probePort ? await isPortListening(probePort, 500) : false;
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
          if (!candidate) {
            inst.status = 'stopped';
            inst.error = `端口 ${configuredPort} 及后续 50 个端口均已被占用`;
            emitState(inst);
            throw createCodedError(inst.error, 'PORT_IN_USE', { port: configuredPort });
          }
          actualPort = candidate;
          setSpawnPort(actualPort);
          spawnArgs = rewritePortInArgs(spawnArgs, configuredPort, actualPort);
        } else {
          inst.status = 'stopped';
          inst.error = `端口 ${configuredPort} 已被占用`;
          emitState(inst);
          throw createCodedError(`端口 ${configuredPort} 已被占用，且未开启自动顺延端口`, 'PORT_IN_USE', {
            port: configuredPort
          });
        }
      }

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
      inst.logBuffer.setMaxLines(getConfiguredMaxLogLines());
      inst.logBuffer.clear();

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

      const timeoutMs = Math.max(1000, Math.round(getConfiguredReadyTimeoutSec(timeoutSec) * 1000));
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
        return { stopped: false, server: toSnapshot(inst) };
      }

      if (inst.status === 'crashed') {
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
      if (inst.workspaceKey === workspaceKey && ACTIVE_DISPLAY_STATUSES.has(inst.status)) {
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
    const targets = [];
    for (const inst of instances.values()) {
      if (ACTIVE_DISPLAY_STATUSES.has(inst.status) || inst.child) {
        targets.push({ workspaceRoot: inst.workspaceRoot, name: inst.name, instanceKey: inst.instanceKey });
      }
    }

    const stopped = [];
    await Promise.allSettled(
      targets.map(async (item) => {
        const res = await stopServer(item.workspaceRoot, item.name);
        if (res.stopped) stopped.push(item.instanceKey);
      })
    );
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

  return {
    listWorkspace,
    listAllRunning,
    startServer,
    stopServer,
    stopWorkspaceAll,
    stopAll,
    getLogs,
    clearLogs,
    hasRunningServers
  };
}
