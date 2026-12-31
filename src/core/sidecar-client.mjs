/**
 * 天工（TianGong）Sidecar 本地环回控制客户端
 * - 负责读取 ${PLUGIN_DATA}/runtime/*.json 中的运行记录并校验字段合法性
 * - 自动清理已失效 PID 的残留记录，损坏 JSON 静默容错不抛异常
 * - 仅依赖 Node.js 内置模块与项目内部原子文件/配置路径辅助模块
 */

import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive, readFileSyncWithRetry } from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';

const SIDECAR_ID = 'tiangong-bridge';
const TOKEN_REGEX = /^[a-f0-9]{48}$/;
const SIDECAR_UNAVAILABLE_MESSAGE = '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。';

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isValidRuntimeRecord(raw) {
  if (!isPlainObject(raw)) return false;
  if (raw.id !== SIDECAR_ID) return false;
  if (!Number.isInteger(raw.pid) || raw.pid <= 0) return false;
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return false;
  if (typeof raw.token !== 'string' || !TOKEN_REGEX.test(raw.token)) return false;
  if (typeof raw.startedAt !== 'number' || !Number.isFinite(raw.startedAt)) return false;
  return true;
}

function readJsonRecord(filePath) {
  let text;
  try {
    text = readFileSyncWithRetry(filePath);
  } catch {
    return null;
  }
  if (!text) return null;
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

async function safeParseResponseJson(res) {
  try {
    if (typeof res?.text === 'function') {
      const raw = await res.text();
      if (!raw || !raw.trim()) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (typeof res?.json === 'function') {
      return await res.json();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 返回 Sidecar 运行态记录目录：${PLUGIN_DATA}/runtime
 */
export function getRuntimeDir(dataDir) {
  return join(getPluginDataDir(dataDir), 'runtime');
}

/**
 * 清理运行目录中已失效 PID 对应的 Sidecar 记录文件
 * - 损坏 JSON 或非天工记录静默跳过不抛异常
 * - 若传入 currentPid，则绝不删除当前进程对应记录
 */
export function pruneStaleRuntimeRecords(runtimeDir, options = {}) {
  const { currentPid, isAlive = isPidAlive } = options || {};
  if (!runtimeDir || typeof runtimeDir !== 'string') return [];
  const aliveCheck = typeof isAlive === 'function' ? isAlive : isPidAlive;

  let entries;
  try {
    entries = readdirSync(runtimeDir);
  } catch {
    return [];
  }

  const removed = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = join(runtimeDir, entry);
    const parsed = readJsonRecord(filePath);
    if (!isPlainObject(parsed)) continue;
    if (parsed.id !== SIDECAR_ID) continue;
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) continue;
    if (Number.isInteger(currentPid) && parsed.pid === currentPid) continue;
    if (!aliveCheck(parsed.pid)) {
      try {
        unlinkSync(filePath);
        removed.push(filePath);
      } catch {
        // 并发已被清理或暂时不可删除时忽略
      }
    }
  }
  return removed;
}

/**
 * 按 startedAt 降序列出当前存活且字段合法的 Sidecar 运行记录
 */
export function listLiveRuntimeRecords(dataDir, options = {}) {
  const { isAlive = isPidAlive } = options || {};
  const aliveCheck = typeof isAlive === 'function' ? isAlive : isPidAlive;
  const rtDir = getRuntimeDir(dataDir);

  let entries;
  try {
    entries = readdirSync(rtDir);
  } catch {
    return [];
  }

  const records = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = join(rtDir, entry);
    const parsed = readJsonRecord(filePath);
    if (!isValidRuntimeRecord(parsed)) continue;
    if (!aliveCheck(parsed.pid)) continue;
    records.push({
      id: SIDECAR_ID,
      pid: parsed.pid,
      version: typeof parsed.version === 'string' ? parsed.version : '',
      port: parsed.port,
      token: parsed.token,
      startedAt: parsed.startedAt,
      procCreatedAt: Number.isFinite(Number(parsed.procCreatedAt)) && Number(parsed.procCreatedAt) > 0
        ? Math.trunc(Number(parsed.procCreatedAt))
        : 0,
      file: filePath
    });
  }

  records.sort((a, b) => (
    (b.startedAt - a.startedAt) ||
    (b.pid - a.pid) ||
    a.file.localeCompare(b.file)
  ));
  return records;
}

/**
 * 对单条 Sidecar 运行记录发起 /health 轻量身份核验
 * - 仅当返回 200 且响应体 id === 'tiangong-bridge' 且 pid 一致时返回 true
 * - 连接失败、超时、非 2xx 或身份不匹配一律返回 false（Fail-Open 不抛异常）
 */
export async function probeSidecarHealth(record, options = {}) {
  if (!isValidRuntimeRecord(record)) return false;
  const { timeoutMs = 600, fetcher = fetch } = options || {};
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : 600;
  try {
    const res = await fetcher(`http://127.0.0.1:${record.port}/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${record.token}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(effectiveTimeout)
    });
    if (!res?.ok) return false;
    const data = await safeParseResponseJson(res);
    return Boolean(data?.ok === true && data?.id === SIDECAR_ID && data?.pid === record.pid);
  } catch {
    return false;
  }
}

/**
 * 向存活的 Sidecar 本地环回控制面发起鉴权 HTTP 请求
 * - 按 startedAt 降序尝试，遇网络/连接失败自动回退下一条记录
 * - 无可用实例或全部不可达时 Fail-Open 返回 SIDECAR_UNAVAILABLE
 */
export async function requestSidecar(path, options = {}) {
  const {
    method = 'GET',
    body,
    dataDir,
    timeoutMs = 8000,
    fetcher = fetch,
    isAlive = isPidAlive
  } = options || {};

  const normalizedPath = typeof path === 'string' && path.startsWith('/')
    ? path
    : `/${String(path || '')}`;
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.round(timeoutMs)
    : 8000;

  const records = listLiveRuntimeRecords(dataDir, { isAlive });
  for (const rec of records) {
    const url = `http://127.0.0.1:${rec.port}${normalizedPath}`;
    const headers = {
      Authorization: `Bearer ${rec.token}`,
      Accept: 'application/json'
    };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(effectiveTimeout)
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetcher(url, init);
    } catch {
      continue;
    }

    const data = await safeParseResponseJson(res);
    const status = Number(res?.status) || 0;
    const ok = Boolean(res?.ok);
    const result = { ok, status, data };
    if (typeof data?.code === 'string' && data.code) {
      result.code = data.code;
    }
    if (typeof data?.error === 'string' && data.error) {
      result.error = data.error;
    } else if (!ok) {
      result.error = `Sidecar 请求失败（HTTP ${status}）`;
    }
    return result;
  }

  return {
    ok: false,
    status: 0,
    code: 'SIDECAR_UNAVAILABLE',
    error: SIDECAR_UNAVAILABLE_MESSAGE
  };
}

/**
 * 通知所有存活的 Sidecar 实例执行优雅停止（支持 onlyIfIdle 防误杀活跃开发服务）
 * - 离线或网络异常 Fail-Open 不抛异常
 */
export async function stopSidecarInstances(dataDir, options = {}) {
  const {
    onlyIfIdle = false,
    timeoutMs = 4000,
    fetcher = fetch,
    isAlive = isPidAlive
  } = options || {};

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.round(timeoutMs)
    : 4000;
  const records = listLiveRuntimeRecords(dataDir, { isAlive });
  const stopPath = onlyIfIdle ? '/runtime/stop?onlyIfIdle=1' : '/runtime/stop';

  let stopped = 0;
  let skippedBusy = 0;

  for (const rec of records) {
    const url = `http://127.0.0.1:${rec.port}${stopPath}`;
    try {
      const res = await fetcher(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rec.token}`,
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(effectiveTimeout)
      });
      const data = await safeParseResponseJson(res);
      if (data?.skipped === 'busy') {
        skippedBusy += 1;
      } else if (res?.ok) {
        stopped += 1;
      }
    } catch {
      // 离线或连接被拒时 Fail-Open 忽略
    }
  }

  return { stopped, skippedBusy };
}
