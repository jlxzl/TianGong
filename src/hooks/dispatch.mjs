/**
 * 天工（TianGong）统一钩子调度入口
 * - 按模块注册表顺序分发 SessionStart / PreToolUse / PreInvocation / Stop
 * - 全链路 Fail-Open：任何异常绝不阻断客户端运行，永远在 stdout 输出合法 JSON 并以 0 退出
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadSettings, getPluginDataDir } from '../core/settings.mjs';
import { quotaGuardModule } from '../modules/quota-guard/index.mjs';

export const REGISTERED_MODULES = Object.freeze([
  quotaGuardModule
]);

export function defaultHookResult(eventName) {
  return eventName === 'PreToolUse' ? { decision: 'allow' } : {};
}

/**
 * 合并多个模块对同一钩子事件的输出
 */
function mergeHookResults(eventName, results) {
  if (!results.length) return defaultHookResult(eventName);
  if (eventName === 'PreToolUse') {
    let decision = '';
    const reasons = [];
    let overwrite = null;
    for (const r of results) {
      if (!r || typeof r !== 'object') continue;
      if (r.overwrite && typeof r.overwrite === 'object') {
        overwrite = { ...(overwrite || {}), ...r.overwrite };
      }
      if (r.reason) reasons.push(r.reason);
      if (r.decision === 'deny') {
        return { decision: 'deny', ...(reasons.length ? { reason: reasons.join('\n') } : {}) };
      }
      if (r.decision === 'force_ask') {
        decision = 'force_ask';
      } else if (r.decision === 'ask' && decision !== 'force_ask') {
        decision = 'ask';
      } else if (r.decision === 'allow' && !decision) {
        decision = 'allow';
      }
    }
    const out = { decision: decision || 'allow' };
    if (reasons.length) out.reason = reasons.join('\n');
    if (overwrite) out.overwrite = overwrite;
    return out;
  }

  if (eventName === 'SessionStart' || eventName === 'PreInvocation') {
    const injectSteps = [];
    let terminationBehavior = '';
    for (const r of results) {
      if (!r || typeof r !== 'object') continue;
      if (Array.isArray(r.injectSteps)) injectSteps.push(...r.injectSteps);
      if (r.terminationBehavior === 'terminate') {
        terminationBehavior = 'terminate';
        break;
      }
    }
    const out = {};
    if (injectSteps.length) out.injectSteps = injectSteps;
    if (terminationBehavior) out.terminationBehavior = terminationBehavior;
    return out;
  }

  if (eventName === 'Stop') {
    for (const r of results) {
      if (r && r.decision === 'continue') {
        return { decision: 'continue', ...(r.reason ? { reason: r.reason } : {}) };
      }
    }
    return {};
  }

  return {};
}

/**
 * 纯函数式钩子分发入口（便于单测与 CLI 复用）
 */
export function dispatchHookEvent(eventName, payload, options = {}) {
  try {
    const dataDir = getPluginDataDir(options.dataDir);
    const settings = options.settings || loadSettings({ dataDir });
    if (!settings.enabled) return defaultHookResult(eventName);

    const ctx = {
      settings,
      dataDir,
      appDataDir: options.appDataDir,
      quotaSamplesPath: options.quotaSamplesPath,
      now: options.now ?? Date.now()
    };

    const results = [];
    for (const mod of options.modules || REGISTERED_MODULES) {
      const handler = mod?.handlers?.[eventName];
      if (typeof handler !== 'function') continue;
      try {
        const res = handler(payload || {}, ctx);
        if (res && typeof res === 'object' && Object.keys(res).length > 0) {
          results.push(res);
          // 遇到硬阻断（deny / terminate）立即短路
          if (res.decision === 'deny' || res.terminationBehavior === 'terminate') {
            break;
          }
        }
      } catch {
        // 单模块异常 Fail-Open，不影响其他模块
      }
    }
    return mergeHookResults(eventName, results);
  } catch {
    return defaultHookResult(eventName);
  }
}

function readStdinUtf8() {
  return new Promise((resolveStdin) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => resolveStdin(raw));
    process.stdin.on('error', () => resolveStdin(''));
  });
}

function safeWriteStdout(text) {
  try {
    process.stdout.write(text);
  } catch {
    // 忽略 EPIPE 等管道提前关闭错误
  }
}

export async function runCli(eventOverride = '') {
  process.stdout.on('error', () => {});
  const cliEventName = eventOverride || process.argv[2] || '';
  try {
    const raw = await readStdinUtf8();
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    const eventName = cliEventName || payload.hookEventName || '';
    const result = dispatchHookEvent(eventName, payload);
    safeWriteStdout(JSON.stringify(result || defaultHookResult(eventName)) + '\n');
  } catch {
    safeWriteStdout(JSON.stringify(defaultHookResult(cliEventName)) + '\n');
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runCli().catch(() => {
    safeWriteStdout(JSON.stringify(defaultHookResult(process.argv[2] || '')) + '\n');
  });
}
