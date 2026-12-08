/**
 * 天工（TianGong）个人 Gemini API Key（BYOK）零凭证只读探测与时间轴工具（零第三方依赖、全链路 Fail-Open）
 * - 适配 Antigravity App v2.39.0+ 本地个人 Gemini API Key 模式
 * - 严禁读取系统凭据库（Credential Manager / Keychain / SecretService）或任何密钥/令牌明文
 * - 仅采信公开布尔状态字段：
 *   1) Language Server GetUserStatus 中的 userStatus.isUsingLocalGeminiApiKey
 *   2) 宿主前端 Redux state.userStatus.isUsingLocalGeminiApiKey（经 Sidecar RPC 实时上报）
 *   3) 本地公开配置文件（config.json / app_storage.json）中的明确布尔开关兜底
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { antigravityUserDataDir } from '../sidecar/paths.mjs';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';

export const MAX_BYOK_TIMELINE_ENTRIES = 256;

const EXACT_BYOK_BOOL_KEYS = new Set([
  'isusinglocalgeminiapikey',
  'uselocalgeminiapikey',
  'usinglocalgeminiapikey',
  'usepersonalgeminiapikey',
  'isusingpersonalgeminiapikey',
  'geminiapikeyenabled',
  'localgeminiapikeyenabled'
]);

function normalizeKey(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * 仅解析明确的布尔值（绝不把任何非布尔密钥字符串当成 true）
 */
export function parseStrictByokBool(rawVal) {
  if (typeof rawVal === 'boolean') return rawVal;
  if (typeof rawVal === 'number') {
    if (rawVal === 1) return true;
    if (rawVal === 0) return false;
    return null;
  }
  if (typeof rawVal === 'string') {
    const s = rawVal.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  return null;
}

/**
 * 从 Language Server GetUserStatus（或等价 JSON 响应）中提取公开布尔态 isUsingLocalGeminiApiKey
 * - Proto3 JSON 在布尔值为 false 时通常省略该键，只要 userStatus 对象存在即可确认 detected=true
 */
export function parseUserStatusByokFlag(body) {
  if (!body || typeof body !== 'object') {
    return { detected: false, active: false };
  }
  if (typeof body.isUsingLocalGeminiApiKey === 'boolean') {
    return { detected: true, active: body.isUsingLocalGeminiApiKey };
  }
  const us = body.userStatus;
  if (us && typeof us === 'object' && !Array.isArray(us)) {
    return {
      detected: true,
      active: us.isUsingLocalGeminiApiKey === true
    };
  }
  return { detected: false, active: false };
}

function scanObjectForByokFlag(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) {
    return null;
  }
  let sawExplicitFalse = false;
  for (const [key, val] of Object.entries(obj)) {
    const cleanKey = normalizeKey(key);
    if (!EXACT_BYOK_BOOL_KEYS.has(cleanKey)) continue;
    const parsed = parseStrictByokBool(val);
    if (parsed === true) return { active: true };
    if (parsed === false) sawExplicitFalse = true;
  }
  if (sawExplicitFalse) {
    return { active: false };
  }
  if (depth < 2) {
    for (const nestedKey of ['userSettings', 'userStatus', 'account', 'settings', 'preferences', 'geminiApiKey']) {
      if (obj[nestedKey] && typeof obj[nestedKey] === 'object' && !Array.isArray(obj[nestedKey])) {
        const res = scanObjectForByokFlag(obj[nestedKey], depth + 1);
        if (res) return res;
      }
    }
  }
  return null;
}

function safeReadJsonFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw || raw.length > 4 * 1024 * 1024) return null;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 零凭证只读探测本地公开配置文件中的 BYOK 布尔开关（不触碰任何凭据库或密钥内容）
 */
export function detectHostByokConfig({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  configJsonPath = '',
  appStoragePath = ''
} = {}) {
  const geminiHome = String(env?.GEMINI_HOME || '').trim() || join(home, '.gemini');
  const resolvedConfigPath = configJsonPath || join(geminiHome, 'config', 'config.json');
  const configObj = safeReadJsonFile(resolvedConfigPath);
  if (configObj) {
    const res = scanObjectForByokFlag(configObj.userSettings || configObj);
    if (res) {
      return {
        detected: true,
        active: res.active,
        source: 'config.json'
      };
    }
  }

  let resolvedStoragePath = appStoragePath;
  if (!resolvedStoragePath) {
    try {
      const userDataDir = antigravityUserDataDir({ platform, env, home });
      if (userDataDir) {
        resolvedStoragePath = join(userDataDir, 'app_storage.json');
      }
    } catch {
      resolvedStoragePath = '';
    }
  }
  const storageObj = safeReadJsonFile(resolvedStoragePath);
  if (storageObj) {
    const res = scanObjectForByokFlag(storageObj);
    if (res) {
      return {
        detected: true,
        active: res.active,
        source: 'app_storage.json'
      };
    }
  }

  return {
    detected: false,
    active: false,
    source: ''
  };
}

/**
 * 规范化 BYOK 状态对象
 */
export function normalizeByokState(raw) {
  if (!raw || typeof raw !== 'object') {
    return { active: false, detected: false, source: '', updatedAt: 0 };
  }
  const updatedAt = Number(raw.updatedAt);
  return {
    active: Boolean(raw.active),
    detected: Boolean(raw.detected),
    source: typeof raw.source === 'string' ? raw.source.trim() : '',
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.round(updatedAt) : 0
  };
}

/**
 * 折叠并按时间升序归一化 BYOK 状态切变时间轴（去重相邻同态）
 */
export function collapseByokTimelineEntries(entries, maxEntries = MAX_BYOK_TIMELINE_ENTRIES) {
  if (!Array.isArray(entries)) return [];
  const sorted = entries
    .map((e) => ({
      active: Boolean(e?.active),
      sinceMs: Number(e?.sinceMs),
      source: typeof e?.source === 'string' ? e.source.trim() : ''
    }))
    .filter((e) => Number.isFinite(e.sinceMs) && e.sinceMs >= 0)
    .sort((a, b) => a.sinceMs - b.sinceMs);

  const out = [];
  for (const item of sorted) {
    if (out.length === 0 || out[out.length - 1].active !== item.active) {
      out.push(item);
    }
  }
  const limit = Math.max(1, Math.min(1024, Math.round(Number(maxEntries) || MAX_BYOK_TIMELINE_ENTRIES)));
  return out.slice(-limit);
}

/**
 * 判定给定毫秒时间戳是否落在个人 Gemini API Key（BYOK）生效时段内
 */
export function isTimestampInByokRange(timeline, timestampMs) {
  if (!Array.isArray(timeline) || timeline.length === 0 || !Number.isFinite(Number(timestampMs))) {
    return false;
  }
  const ts = Number(timestampMs);
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (ts >= timeline[i].sinceMs) {
      return Boolean(timeline[i].active);
    }
  }
  return false;
}

/**
 * 判定区间 (startMs, endMs] 是否与任意 BYOK 生效时段存在重叠
 */
export function hasByokOverlapInRange(timeline, startMs, endMs) {
  if (!Array.isArray(timeline) || timeline.length === 0) return false;
  const s = Number(startMs);
  const e = Number(endMs);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return false;
  if (isTimestampInByokRange(timeline, s) || isTimestampInByokRange(timeline, e)) {
    return true;
  }
  for (const item of timeline) {
    if (item.active && item.sinceMs >= s && item.sinceMs <= e) {
      return true;
    }
  }
  return false;
}

/**
 * 自定义 quotaSamplesPath JSON 模式的伴生 BYOK 状态文件路径
 */
export function getByokStateJsonPath(quotaSamplesPath) {
  if (typeof quotaSamplesPath !== 'string' || !quotaSamplesPath.trim()) return '';
  return join(dirname(quotaSamplesPath.trim()), 'byok-state.json');
}

export function readByokStateJsonFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return {
      state: { active: false, detected: false, source: '', updatedAt: 0 },
      timeline: []
    };
  }
  try {
    const raw = readFileSyncWithRetry(filePath);
    if (!raw) {
      return {
        state: { active: false, detected: false, source: '', updatedAt: 0 },
        timeline: []
      };
    }
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const state = normalizeByokState(parsed?.state || parsed);
    const timeline = collapseByokTimelineEntries(parsed?.timeline);
    return { state, timeline };
  } catch {
    return {
      state: { active: false, detected: false, source: '', updatedAt: 0 },
      timeline: []
    };
  }
}

export function recordByokStateJsonFile(filePath, active, { source = '', now = Date.now() } = {}) {
  if (!filePath) {
    return {
      state: normalizeByokState({ active: Boolean(active), detected: true, source, updatedAt: now }),
      timeline: [],
      changed: false
    };
  }
  return withFileLockSync(`${filePath}.lock`, () => {
    const prev = readByokStateJsonFile(filePath);
    const ts = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.round(Number(now)) : Date.now();
    const boolActive = Boolean(active);
    const cleanSource = typeof source === 'string' ? source.trim() : '';
    const nextState = {
      active: boolActive,
      detected: true,
      source: cleanSource || prev.state.source,
      updatedAt: ts
    };
    const timeline = prev.timeline.slice();
    let changed = !prev.state.detected || prev.state.active !== boolActive;

    if (timeline.length === 0) {
      timeline.push({
        active: boolActive,
        sinceMs: boolActive ? ts : 0,
        source: nextState.source
      });
    } else {
      const last = timeline[timeline.length - 1];
      if (Boolean(last.active) !== boolActive) {
        const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
        timeline.push({ active: boolActive, sinceMs, source: nextState.source });
        changed = true;
      }
    }

    const collapsed = collapseByokTimelineEntries(timeline);
    atomicWriteFileSync(
      filePath,
      JSON.stringify({ state: nextState, timeline: collapsed }, null, 2) + '\n'
    );
    return { state: nextState, timeline: collapsed, changed };
  });
}
