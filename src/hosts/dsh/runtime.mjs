/**
 * DSH 宿主运行时：数据目录、配置缓存、脱敏日志与工作区解析。
 *
 * 约定：
 * - 所有失败走 Fail-Open，绝不因为天工自身异常阻断宿主对话。
 * - 日志只写宿主侧数据目录，写入前统一脱敏，且限制单文件体积。
 * - 配置读取带缓存，写配置必须走 settings.mjs 的原子保存。
 */

import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadSettings, saveSettings, getSettingsPath } from '../../core/settings.mjs';
import {
  redactCredentialText,
  redactCredentialsDeep,
  redactSensitiveObject,
  redactSensitiveText
} from '../../core/privacy-redact.mjs';
import { createDshHostContext, describeDshHostContext } from './host-context.mjs';
import { registerTiangongHomeForData } from '../../core/tiangong-home.mjs';

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const SETTINGS_CACHE_MAX = 2;

/**
 * DSH 侧对共享设置的投影：
 * - 去掉只对 Antigravity 有意义的字段（如 CDP 自动开启），避免在 DSH 里被误读为能力；
 * - 标注固定 Gemini 模型绑定在 DSH 不适用，DSH 版只用宿主可用模型。
 */
const AG_ONLY_SETTINGS = Object.freeze({
  modules: {
    devServers: { autoEnableCdp: false }
  }
});

function mergeOverlay(target, overlay) {
  for (const [key, value] of Object.entries(overlay || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      target[key] = target[key] && typeof target[key] === 'object' ? target[key] : {};
      mergeOverlay(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

/** 把共享设置投影成 DSH 视角：补齐 AG 专属字段的安全值，并标注固定模型绑定不适用。 */
export function projectSettingsForDsh(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  const next = structuredClone(settings);
  mergeOverlay(next, AG_ONLY_SETTINGS);
  const routing = next.modules?.quotaGuard?.modelRouting;
  if (routing && typeof routing === 'object') {
    routing.fixedGeminiDefaultsHidden = true;
  }
  return next;
}

/**
 * 日志脱敏：先走统一凭据规则（覆盖 bearer/私钥/云密钥/URL 凭据），再走敏感字段与个人路径规则。
 * 只做其中一种会漏：redactSensitiveObject 的规则集不含 bearer token。
 */
function redactForLog(value, prefixes = []) {
  try {
    const scrub = (text) => {
      let out = String(text);
      // 通用规则只罩住用户主目录；工作区/数据目录常在其它盘符下，这里按本次运行的前缀再遮一层。
      for (const [prefix, label] of prefixes) {
        if (!prefix || prefix.length < 4) continue;
        const variants = [prefix, prefix.replaceAll('\\', '/'), prefix.replaceAll('/', '\\')];
        for (const variant of variants) {
          if (variant && out.includes(variant)) out = out.split(variant).join(label);
        }
      }
      return out;
    };
    const credentialSafe = typeof value === 'string'
      ? scrub(redactCredentialText(scrub(value)))
      : redactCredentialsDeep(value).value;
    if (typeof credentialSafe === 'string') return scrub(redactSensitiveText(credentialSafe, {}));
    return scrubStrings(redactSensitiveObject(credentialSafe, {}), scrub);
  } catch {
    return '[已脱敏:规则异常]';
  }
}

/** 递归把对象里的字符串按同一规则处理（只用于日志载荷，结构保持原样）。 */
function scrubStrings(value, scrub, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, scrub, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubStrings(item, scrub, depth + 1);
    return out;
  }
  return value;
}

function safeMkdir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

function todayStamp(now) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

/**
 * @param {ReturnType<typeof createDshHostContext>} host
 * @param {{ now?: () => number }} [options]
 */
export function createLogger(host, options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const logDir = join(host.dataDir, 'logs');
  const settingsCache = new Map();
  const prefixes = logPrefixesFor(host, options);

  function logPath() {
    return join(logDir, `dsh-host-${todayStamp(now())}.jsonl`);
  }

  function log(kind, payload = {}) {
    try {
      if (!safeMkdir(logDir)) return;
      const target = logPath();
      let size = 0;
      try {
        size = statSync(target).size;
      } catch {
        size = 0;
      }
      if (size > MAX_LOG_BYTES) return;
      const record = {
        t: now(),
        kind: String(kind || 'event'),
        data: redactForLog(payload, prefixes)
      };
      appendFileSync(target, JSON.stringify(record) + '\n', 'utf8');
    } catch {
      // 日志失败不影响宿主
    }
  }

  function loadSettingsCached() {
    try {
      const file = getSettingsPath(host.dataDir);
      let stamp = 'missing';
      try {
        const st = statSync(file);
        stamp = `${st.mtimeMs}:${st.size}`;
      } catch {
        stamp = 'missing';
      }
      const cached = settingsCache.get(file);
      if (cached && cached.stamp === stamp) return cached.value;
      const value = projectSettingsForDsh(loadSettings({ dataDir: host.dataDir }));
      if (settingsCache.size >= SETTINGS_CACHE_MAX) settingsCache.clear();
      settingsCache.set(file, { stamp, value });
      return value;
    } catch {
      return projectSettingsForDsh(loadSettings({ dataDir: host.dataDir }));
    }
  }

  function saveSettingsPatch(patch, opts = {}) {
    const next = saveSettings(patch, { dataDir: host.dataDir, ...opts });
    settingsCache.clear();
    return next;
  }

  function redact(text) {
    try {
      return redactForLog(String(text || ''));
    } catch {
      return '[已脱敏]';
    }
  }

  return { log, loadSettings: loadSettingsCached, saveSettings: saveSettingsPatch, redact, describe: () => describeDshHostContext(host) };
}

/** 本次运行需要额外遮挡的目录前缀（最长优先，避免短前缀先替换掉长前缀的一部分）。 */
function logPrefixesFor(host, options = {}) {
  const workspace = typeof options.workspace === 'function' ? options.workspace() : options.workspace;
  const pairs = [
    [host.dataDir, '<TG_DATA>'],
    [host.tiangongHome, '<TG_HOME>'],
    [host.dshHome, '<DSH_HOME>'],
    [typeof workspace === 'string' ? workspace : '', '<WORKSPACE>']
  ].filter(([prefix]) => typeof prefix === 'string' && prefix.length >= 4);
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

/**
 * 解析一次工具调用所属工作区：显式参数 > 会话工作区（宿主服务） > 空。
 * 不读取 process.cwd()，避免把宿主启动目录当成用户项目。
 */
export function resolveCallWorkspace(ctx, exec, explicit) {
  const explicitPath = typeof explicit === 'string' && explicit.trim() ? explicit.trim() : '';
  if (explicitPath) return explicitPath;
  try {
    const agent = exec && exec.agent;
    const wd = ctx && ctx.get ? ctx.get('workingDirectory') : undefined;
    if (agent && wd && typeof wd.get === 'function') {
      const session = agent.session;
      if (session) return String(wd.get(session) || '');
    }
  } catch {
    // 宿主服务缺失时保持空工作区
  }
  return '';
}

/**
 * 创建一次插件实例的运行时。宿主上下文来自配置或环境，显式传入后不再变化。
 */
export function createRuntime(config = {}, meta = {}) {
  const host = createDshHostContext({
    dataDir: config.dataDir,
    tiangongHome: config.tiangongHome,
    profile: config.profile,
    version: meta.version
  });
  // 用户显式配置了自定义共享根时，绑定到本插件数据目录：
  // 仍只传 dataDir 的共享入口（记忆台、审批、挖掘、锁等）也解析到同一共享库，避免回落默认根。
  // 未配置（或重载后取消配置）时显式注销，避免同进程内残留旧绑定。
  const explicitHome = typeof config.tiangongHome === 'string' && config.tiangongHome.trim() ? host.tiangongHome : '';
  registerTiangongHomeForData(host.dataDir, explicitHome);
  const workspaceForLog = () => {
    try {
      const configured = config.workspace || process.env.TIANGONG_WORKSPACE || '';
      return typeof configured === 'string' ? configured : '';
    } catch {
      return '';
    }
  };
  const logger = createLogger(host, { workspace: workspaceForLog });
  const runtime = {
    host,
    logger,
    /** 插件行配置（cordis.patch.yml 里本行的 config），只读快照。 */
    config: () => (config && typeof config === 'object' ? config : {}),
    settings: () => logger.loadSettings(),
    updateSettings: (patch, opts) => logger.saveSettings(patch, opts),
    workspaceRoot: () => {
      try {
        const configured = config.workspace || process.env.TIANGONG_WORKSPACE || '';
        return typeof configured === 'string' ? configured : '';
      } catch {
        return '';
      }
    }
  };
  logger.log('runtime/created', { describe: logger.describe() });
  return runtime;
}
