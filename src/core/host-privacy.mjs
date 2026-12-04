/**
 * 天工（TianGong）宿主隐私设置只读探测模块（零第三方依赖、全链路 Fail-Open）
 * - 联动 Antigravity App v2.38.0+「Settings > Account > Hide name and email」开关
 * - 仅只读检查本地公开配置文件（~/.gemini/config/config.json 与 Antigravity app_storage.json）
 * - 绝不读取或透出任何凭证、令牌或邮箱明文
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { antigravityUserDataDir } from '../sidecar/paths.mjs';

const EXACT_HIDE_ACCOUNT_KEYS = new Set([
  'hidenameandemail',
  'hideemailandname',
  'hideaccountinfo',
  'hideaccountemail',
  'hideuseremail',
  'hideemail',
  'hideprofileinfo',
  'hideaccountdetails',
  'masknameandemail',
  'maskemail',
  'maskaccountinfo',
  'accountprivacymode',
  'privacyhidenameandemail',
  'streamerprivacymode',
  'screenshareprivacy'
]);

const HIDE_ACCOUNT_KEY_RE =
  /(?:(?:hide|mask|obfuscate|redact|anonymize).*(?:email|nameandemail|accountinfo|accountidentity|profileinfo|userinfo)|(?:email|nameandemail|accountinfo|accountidentity).*(?:hidden|masked|privacy|redacted))/i;

function normalizeKey(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isHostPrivacyFlagKey(rawKey) {
  const clean = normalizeKey(rawKey);
  if (!clean) return false;
  if (EXACT_HIDE_ACCOUNT_KEYS.has(clean)) return true;
  return HIDE_ACCOUNT_KEY_RE.test(clean);
}

export function parseHostPrivacyBool(rawVal) {
  if (typeof rawVal === 'boolean') return rawVal;
  if (typeof rawVal === 'number') {
    if (rawVal === 1) return true;
    if (rawVal === 0) return false;
    return null;
  }
  if (typeof rawVal === 'string') {
    const s = rawVal.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    if (s.startsWith('{') && s.endsWith('}')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.enabled === 'boolean') return parsed.enabled;
          if (typeof parsed.value === 'boolean') return parsed.value;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function scanObjectForPrivacyFlag(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) {
    return null;
  }
  let sawExplicitFalse = false;
  for (const [key, val] of Object.entries(obj)) {
    if (isHostPrivacyFlagKey(key)) {
      const parsed = parseHostPrivacyBool(val);
      if (parsed === true) return { matchedKey: key, hidden: true };
      if (parsed === false) sawExplicitFalse = true;
    }
  }
  if (sawExplicitFalse) {
    return { matchedKey: '', hidden: false };
  }
  if (depth < 2) {
    for (const nestedKey of ['userSettings', 'account', 'privacy', 'preferences', 'settings']) {
      if (obj[nestedKey] && typeof obj[nestedKey] === 'object' && !Array.isArray(obj[nestedKey])) {
        const res = scanObjectForPrivacyFlag(obj[nestedKey], depth + 1);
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
 * 探测宿主 Antigravity 是否开启了「隐藏姓名和邮箱（Hide name and email）」
 */
export function detectHostHideAccountEmail({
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
    const res = scanObjectForPrivacyFlag(configObj.userSettings || configObj);
    if (res) {
      return {
        detected: true,
        hidden: res.hidden,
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
    const res = scanObjectForPrivacyFlag(storageObj);
    if (res) {
      return {
        detected: true,
        hidden: res.hidden,
        source: 'app_storage.json'
      };
    }
  }

  return {
    detected: false,
    hidden: false,
    source: ''
  };
}
