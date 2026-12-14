/**
 * 天工（TianGong）统一钩子调度入口
 * - 按模块注册表顺序分发 PreToolUse / PreInvocation / Stop
 * - 全链路 Fail-Open：任何异常绝不阻断客户端运行，永远在 stdout 输出合法 JSON 并以 0 退出
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { ensureAntigravityHostFacts } from '../core/host-facts-antigravity.mjs';
import { loadSettings, getPluginDataDir } from '../core/settings.mjs';
import { quotaGuardModule } from '../modules/quota-guard/index.mjs';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { collectResidentCorpus } from '../core/resident-rules.mjs';

// Antigravity 入口：模块初始化即注册宿主事实提供者，把本地数据库读取能力注入宿主无关模块（幂等，可重复调用）
ensureAntigravityHostFacts();

export const REGISTERED_MODULES = Object.freeze([
  quotaGuardModule
]);

export function defaultHookResult(eventName) {
  return eventName === 'PreToolUse' ? { decision: 'allow' } : {};
}

/**
 * 合并多个模块对同一钩子事件的输出
 */
function mergeHookResults(eventName, results, prepareInjection) {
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
      if (r.reason) reasons.push(redactCredentialText(r.reason));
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
    // 只输出已检查的改写。执行参数一旦有凭据或不能无损检查，就放弃该次改写，不给宿主下发占位命令。
    if (overwrite) {
      const checked = redactCredentialsDeep(overwrite);
      if (!checked.failed && !checked.count && JSON.stringify(checked.value) === JSON.stringify(overwrite)) {
        out.overwrite = overwrite;
      }
    }
    return out;
  }

  if (eventName === 'PreInvocation') {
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
    if (injectSteps.length) out.injectSteps = injectSteps.map(prepareInjection);
    if (terminationBehavior) out.terminationBehavior = terminationBehavior;
    return out;
  }

  if (eventName === 'Stop') {
    for (const r of results) {
      if (r && r.decision === 'continue') {
        return { decision: 'continue', ...(r.reason ? { reason: redactCredentialText(r.reason) } : {}) };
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

    // 情境提醒必须在预算内完成出口检查，其他模块（含早退的熔断分支）在合并时统一检查。
    const prepared = new WeakSet();
    const prepareInjection = (step) => prepared.has(step) ? step : redactCredentialsDeep(step).value;
    const ctx = {
      prepareSystemMessage(text) {
        const message = Object.freeze({ systemMessage: redactCredentialText(text) });
        const step = Object.freeze({ systemMessage: message });
        prepared.add(step);
        return step;
      },
      settings,
      dataDir,
      appDataDir: options.appDataDir,
      quotaSamplesPath: options.quotaSamplesPath,
      // 常驻规则来源由 AG 入口注入；共享送达逻辑不静态依赖 AG 目录读取。
      collectResidentCorpus: options.collectResidentCorpus || collectResidentCorpus,
      now: options.now ?? Date.now(),
      // 可注入的单调时钟与 AG 配置目录（单测与回放用；线上缺省为 performance.now 与 ~/.gemini/config）
      ...(typeof options.perfNow === 'function' ? { perfNow: options.perfNow } : {}),
      ...(options.agConfigRoot ? { agConfigRoot: options.agConfigRoot } : {})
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
    return mergeHookResults(eventName, results, prepareInjection);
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
