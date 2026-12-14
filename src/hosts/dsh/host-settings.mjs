/**
 * DSH 设置存储：把天工设置投影到宿主自身的设置服务（`ctx.settings`）。
 *
 * 两层继续保留，职责分开：
 * - 天工自己的 settings.json 仍是权威存储（AG 与 DSH 共用同一套字段与校验）；
 * - 宿主的设置服务只承载**当前 profile 可见的少量开关**，让用户在宿主设置页里直接看到与修改，
 *   写回时按白名单投影到天工设置，不把整棵设置树塞给宿主。
 */

import { loadSettings, saveSettings } from '../../core/settings.mjs';

export const SETTINGS_NAMESPACE = 'tiangong';

/** 宿主可见字段：扁平键 → 天工设置的取值/写回实现。 */
export const HOST_EXPOSED_FIELDS = Object.freeze({
  enabled: {
    label: '启用天工',
    description: '关闭后不再注入常驻协议、记忆送达与工具执行前的守卫。',
    read: (settings) => settings.enabled !== false,
    write: (value) => ({ enabled: Boolean(value) })
  },
  instantMemoryEnabled: {
    label: '即时记忆',
    description: '允许模型在新会话中直接写入项目记忆。',
    read: (settings) => settings.modules?.quotaGuard?.evolution?.instantMemoryEnabled !== false,
    write: (value) => ({ modules: { quotaGuard: { evolution: { instantMemoryEnabled: Boolean(value) } } } })
  },
  memoryRecallEnabled: {
    label: '记忆送达',
    description: '新会话开局注入记忆索引，并在情境触发时提醒。',
    read: (settings) => settings.modules?.quotaGuard?.evolution?.memoryRecallEnabled !== false,
    write: (value) => ({ modules: { quotaGuard: { evolution: { memoryRecallEnabled: Boolean(value) } } } })
  },
  autoEvolveEnabled: {
    label: '自动提炼',
    description: '空闲且余额可核实时自动提炼项目经验；余额不可知时自动暂停，手动入口保留。',
    read: (settings) => settings.modules?.quotaGuard?.evolution?.autoEvolveEnabled !== false,
    write: (value) => ({ modules: { quotaGuard: { evolution: { autoEvolveEnabled: Boolean(value) } } } })
  },
  agentToolsEnabled: {
    label: '开发服务器工具',
    description: '允许模型列出、启动、停止本地开发服务器并读取日志。',
    read: (settings) => settings.modules?.devServers?.agentToolsEnabled !== false,
    write: (value) => ({ modules: { devServers: { agentToolsEnabled: Boolean(value) } } })
  }
});

/** 读取宿主可见设置的当前快照。 */
export function readHostSettings(dataDir) {
  const settings = loadSettings({ dataDir });
  const values = {};
  for (const [key, field] of Object.entries(HOST_EXPOSED_FIELDS)) {
    try {
      values[key] = Boolean(field.read(settings));
    } catch {
      values[key] = null;
    }
  }
  return values;
}

/**
 * 把宿主设置页提交的扁平键写回天工设置。只接受白名单键与布尔值，
 * 其它键忽略并在返回值里列出，不报错也不写入。
 */
export function applyHostSettings(patch, dataDir) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const merged = {};
  const applied = [];
  const ignored = [];
  for (const [key, value] of Object.entries(input)) {
    const field = HOST_EXPOSED_FIELDS[key];
    if (!field || typeof value !== 'boolean') {
      ignored.push(key);
      continue;
    }
    deepMerge(merged, field.write(value));
    applied.push(key);
  }
  if (applied.length === 0) return { applied, ignored, settings: null };
  const settings = saveSettings(merged, { dataDir });
  return { applied, ignored, settings };
}

function deepMerge(target, source) {
  for (const [key, value] of Object.entries(source || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      target[key] = target[key] && typeof target[key] === 'object' ? target[key] : {};
      deepMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

/**
 * 尝试把天工设置注册进宿主设置服务。宿主没有该服务或接口不匹配时静默跳过，
 * 返回 `{ registered: false, reason }`，不阻断插件其它功能。
 */
export function registerHostSettings(ctx, runtime) {
  let service;
  try {
    service = ctx && typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
  } catch {
    service = undefined;
  }
  if (!service || typeof service.configure !== 'function') {
    runtime.logger.log('settings/host-unavailable', {});
    return { registered: false, reason: 'host settings service unavailable' };
  }
  try {
    service.configure({
      namespace: SETTINGS_NAMESPACE,
      title: '天工',
      fields: Object.entries(HOST_EXPOSED_FIELDS).map(([key, field]) => ({
        key,
        type: 'boolean',
        label: field.label,
        description: field.description,
        read: () => readHostSettings(runtime.host.dataDir)[key],
        write: (value) => {
          const result = applyHostSettings({ [key]: value }, runtime.host.dataDir);
          if (result.ignored.length || !result.applied.length) return false;
          return true;
        }
      }))
    });
  } catch (error) {
    runtime.logger.log('settings/host-configure-failed', { error: String(error && error.message ? error.message : error) });
    return { registered: false, reason: 'host settings configure failed' };
  }
  runtime.logger.log('settings/host-registered', { namespace: SETTINGS_NAMESPACE });
  return { registered: true, reason: '' };
}
