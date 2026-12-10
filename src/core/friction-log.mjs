/**
 * 天工（TianGong）Hook 侧零依赖摩擦信号追加日志模块
 * 严格禁引数据库与配置模块，仅依赖 Node 内置文件系统/路径/系统/加密模块，全链路 Fail-Open
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';

const MAX_SIGNAL_LINE_BYTES = 4096;
const KNOWN_SIGNAL_KEYS = new Set([
  'uid',
  'type',
  'signalType',
  'ts',
  'workspaceHash',
  'conversationId',
  'target',
  'fingerprint',
  'payload'
]);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 解析天工插件数据目录（零内部模块耦合，保持 Hook 侧极简启动开销）
 */
export function resolvePluginDataDir(opts = {}) {
  if (typeof opts === 'string' && opts.trim()) {
    return opts.trim();
  }
  const dataDir = opts && typeof opts === 'object' ? opts.dataDir : '';
  if (typeof dataDir === 'string' && dataDir.trim()) {
    return dataDir.trim();
  }
  const appDataDir = opts && typeof opts === 'object' ? opts.appDataDir : '';
  if (typeof appDataDir === 'string' && appDataDir.trim()) {
    return join(appDataDir.trim(), 'plugin_data', 'tiangong');
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'tiangong');
}

/**
 * 获取待归并摩擦信号队列文件路径
 */
export function getPendingSignalsPath(dataDir) {
  const baseDir = resolvePluginDataDir(typeof dataDir === 'string' ? { dataDir } : dataDir);
  return join(baseDir, 'pending-signals.jsonl');
}

/**
 * 计算摩擦信号幂等唯一标识（sha256 前 24 位十六进制）
 */
export function computeSignalUid({
  ts = 0,
  conversationId = '',
  signalType,
  type,
  target = '',
  fingerprint = ''
} = {}) {
  const normTs = Number.isFinite(Number(ts)) ? Math.trunc(Number(ts)) : 0;
  const normConv = String(conversationId ?? '');
  const normType = String(signalType ?? type ?? '');
  const normTarget = String(target ?? '');
  const normFp = String(fingerprint ?? '');
  const raw = `${normTs}|${normConv}|${normType}|${normTarget}|${normFp}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24);
}

/**
 * 安全的 JSON 序列化（支持 BigInt 兜底；循环引用由前置 sanitizeJsonValue 处理）
 */
function safeJsonStringify(value) {
  return JSON.stringify(value, (_key, val) => (typeof val === 'bigint' ? val.toString() : val));
}

/**
 * 清理并浅层消毒待落盘的任意 payload 值，防止循环引用或 BigInt 导致 JSON.stringify 失败
 */
function sanitizeJsonValue(value, depth = 0, ancestors = new Set()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : null;
  if (t === 'bigint') return value.toString();
  if (t !== 'object') return String(value);

  if (ancestors.has(value)) return '[Circular]';
  if (depth >= 8) return '[MaxDepth]';

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJsonValue(item, depth + 1, ancestors));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
      out[k] = sanitizeJsonValue(v, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * 判断指定 UTF-16 索引位置是否位于合法代理对中间（前一码元为高代理、当前码元为低代理）
 */
function isInsideSurrogatePair(text, index) {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

/**
 * 按 JSON 序列化后的 UTF-8 字节预算精确截断字符串（不劈开 UTF-16 代理对，严格单调收敛）
 */
function truncateStringForJsonBytes(str, maxJsonBytes) {
  const text = String(str || '');
  if (maxJsonBytes <= 2) return '';
  if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= maxJsonBytes) {
    return text;
  }

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    let probe = mid;
    if (isInsideSurrogatePair(text, probe)) {
      if (probe - 1 > low) {
        probe -= 1;
      } else if (probe + 1 <= high) {
        probe += 1;
      } else {
        break;
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(text.slice(0, probe)), 'utf8');
    if (bytes <= maxJsonBytes) {
      low = probe;
    } else {
      high = probe - 1;
    }
  }

  const end = isInsideSurrogatePair(text, low) ? low - 1 : low;
  return text.slice(0, Math.max(0, end));
}

/**
 * 将记录序列化为不超过 MAX_SIGNAL_LINE_BYTES（含末尾换行）的合法单行 JSON
 */
function serializeBoundedSignalLine(record) {
  const maxBodyBytes = MAX_SIGNAL_LINE_BYTES - 1; // 预留末尾 \n 的 1 字节
  let json = safeJsonStringify(record);
  if (Buffer.byteLength(json, 'utf8') <= maxBodyBytes) {
    return { line: `${json}\n`, truncated: false };
  }

  // 进入受控截断：优先保留核心标识字段并压缩 payload 与 target
  const next = {
    uid: record.uid,
    ts: record.ts,
    workspaceHash: record.workspaceHash,
    conversationId: record.conversationId,
    signalType: record.signalType,
    target: record.target,
    fingerprint: record.fingerprint,
    payload: {},
    truncated: true
  };

  // 若清空 payload 后本身仍超限，先按预算裁剪 target 与长元字段
  const shrinkMetaFields = (reservePayloadBytes) => {
    const targetLimit = maxBodyBytes - reservePayloadBytes;
    const baseWithoutTarget = { ...next, target: '' };
    let baseBytes = Buffer.byteLength(safeJsonStringify(baseWithoutTarget), 'utf8');
    if (baseBytes > targetLimit) {
      next.fingerprint = truncateStringForJsonBytes(next.fingerprint, 128);
      next.conversationId = truncateStringForJsonBytes(next.conversationId, 128);
      next.workspaceHash = truncateStringForJsonBytes(next.workspaceHash, 64);
      next.signalType = truncateStringForJsonBytes(next.signalType, 64);
      baseBytes = Buffer.byteLength(safeJsonStringify({ ...next, target: '' }), 'utf8');
    }
    const targetBudget = Math.max(2, targetLimit - baseBytes + 2); // +2 抵消空串 "" 占用的引号
    next.target = truncateStringForJsonBytes(next.target, targetBudget);
  };

  const payloadJson = safeJsonStringify(record.payload);
  const targetLenBytes = Buffer.byteLength(JSON.stringify(next.target), 'utf8');
  if (targetLenBytes > 1024) {
    // target 异常超长时先收紧 target，为 payload 留出合理空间
    next.target = truncateStringForJsonBytes(next.target, 1024);
  }

  shrinkMetaFields(0);

  const overheadWithPreview = Buffer.byteLength(
    safeJsonStringify({ ...next, payload: { preview: '', truncated: true } }),
    'utf8'
  );
  const previewBudget = maxBodyBytes - overheadWithPreview + 2;
  if (previewBudget > 32 && payloadJson && payloadJson !== '{}') {
    next.payload = {
      preview: truncateStringForJsonBytes(payloadJson, previewBudget),
      truncated: true
    };
  } else {
    next.payload = {};
  }

  json = safeJsonStringify(next);
  if (Buffer.byteLength(json, 'utf8') > maxBodyBytes) {
    next.payload = {};
    shrinkMetaFields(0);
    json = safeJsonStringify(next);
  }

  return { line: `${json}\n`, truncated: true };
}

/**
 * 将一条摩擦信号安全追加至 ${PLUGIN_DATA}/pending-signals.jsonl（单行 JSON <= 4096 字节，全程 Fail-Open）
 */
export function appendPendingSignal(signal, { dataDir } = {}) {
  try {
    if (!signal || typeof signal !== 'object' || Array.isArray(signal)) {
      return { ok: false };
    }

    const signalType = String(signal.signalType ?? signal.type ?? '').trim();
    if (!signalType) {
      return { ok: false };
    }

    const rawTs = Number(signal.ts);
    const ts = Number.isFinite(rawTs) && rawTs > 0 ? Math.trunc(rawTs) : Date.now();
    const workspaceHash = String(signal.workspaceHash ?? '').trim();
    const conversationId = String(signal.conversationId ?? '').trim();
    const target = String(signal.target ?? '');
    const fingerprint = String(signal.fingerprint ?? '').trim();

    const extraPayload = {};
    for (const [k, v] of Object.entries(signal)) {
      if (KNOWN_SIGNAL_KEYS.has(k) || FORBIDDEN_KEYS.has(k) || v === undefined) continue;
      extraPayload[k] = sanitizeJsonValue(v);
    }

    let payload;
    if (signal.payload !== undefined && signal.payload !== null) {
      if (typeof signal.payload === 'object' && !Array.isArray(signal.payload)) {
        payload = { ...extraPayload, ...sanitizeJsonValue(signal.payload) };
      } else {
        payload = { ...extraPayload, value: sanitizeJsonValue(signal.payload) };
      }
    } else {
      payload = extraPayload;
    }

    let uid;
    if (typeof signal.uid === 'string' && signal.uid.trim()) {
      const rawUid = signal.uid.trim();
      uid = Buffer.byteLength(rawUid, 'utf8') > 64
        ? createHash('sha256').update(rawUid, 'utf8').digest('hex').slice(0, 24)
        : rawUid;
    } else {
      uid = computeSignalUid({ ts, conversationId, signalType, target, fingerprint });
    }

    const record = {
      uid,
      ts,
      workspaceHash,
      conversationId,
      signalType,
      target,
      fingerprint,
      payload
    };

    const { line, truncated } = serializeBoundedSignalLine(record);
    const filePath = getPendingSignalsPath(dataDir);
    withFileLockSync(`${filePath}.lock`, () => {
      appendFileSyncWithRetry(filePath, line);
    }, { timeoutMs: 800, staleMs: 10000 });

    return {
      ok: true,
      uid,
      bytes: Buffer.byteLength(line, 'utf8'),
      truncated
    };
  } catch {
    return { ok: false };
  }
}
