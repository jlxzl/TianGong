/**
 * 天工 DSH 宿主编排入口。
 *
 * 该文件是 DSH 插件包 dist/host.mjs 的唯一入口，职责只有三件：
 * 1. 建立宿主运行时（数据目录、配置、日志）；
 * 2. 按子系统装配注册（工具、提示词、事件、后台任务、客户端接口）；
 * 3. 卸载时按注册顺序回收资源。
 *
 * 所有子系统都必须自己兜底，这里只保证「一个子系统失败不拖垮其它子系统」。
 */

import { createRuntime } from './runtime.mjs';
import { registerStatusTools } from './tools/status.mjs';
import { registerMemoryTools } from './tools/memory.mjs';
import { registerHostEvents } from './events.mjs';
import { registerPromptSections } from './prompt.mjs';
import { registerGuardBus } from './guards.mjs';
import { registerConsoleRoute } from './console-api.mjs';
import {
  registerBaseConsoleOps,
  registerCostConsoleOps,
  registerDevServerConsoleOps,
  registerEvolutionConsoleOps,
  registerFileConsoleOps,
  registerInsightConsoleOps,
  registerPolicyConsoleOps,
  registerRoleConsoleOps,
  registerMaintenanceConsoleOps,
  registerFleetContextConsoleOps,
  registerScultaConsoleOps,
  registerReviewConsoleOps,
  registerSemanticConsoleOps
} from './console-ops.mjs';
import { registerSkills } from './skills.mjs';
import { registerDevServerTools } from './dev-servers.mjs';
import { evolutionAvailable } from './evolution-gates.mjs';
import { scheduleEvolution } from './evolution.mjs';
import { scheduleMemoryMaintenance } from './memory-maintenance.mjs';
import { registerHostSettings } from './host-settings.mjs';
import { registerMemoryConsoleOps } from './memory-console.mjs';
import { installEvolveEngine } from './evolve-engine.mjs';

export const name = 'tiangong-dsh';
export const inject = ['tools', 'systemPrompt'];

const PLUGIN_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.26.0';

/**
 * 逐个装配子系统；单个失败只记录诊断，不影响宿主。
 * @param {object} ctx Cordis 插件上下文
 * @param {object} runtime 宿主运行时
 * @param {Array<{ id: string, setup: (ctx: object, runtime: object) => (void | (() => void)) }>} subsystems
 */
function mountSubsystems(ctx, runtime, subsystems) {
  const disposers = [];
  for (const subsystem of subsystems) {
    try {
      const dispose = subsystem.setup(ctx, runtime);
      if (typeof dispose === 'function') disposers.push(dispose);
      runtime.status.markReady(subsystem.id);
    } catch (error) {
      runtime.status.markFailed(subsystem.id, error);
      runtime.logger.log('subsystem/failed', { id: subsystem.id, error: String(error && error.message ? error.message : error) });
    }
  }
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 卸载失败不阻断其它资源回收
      }
    }
  };
}

export function apply(ctx, config = {}) {
  const runtime = createRuntime(config, { version: PLUGIN_VERSION });
  // 控制台操作只拿到 runtime，这里保存住宿主上下文，供需要服务的操作（如账号余额）使用。
  runtime.ctx = ctx;
  runtime.status = createSubsystemStatus();
  runtime.logger.log('plugin/apply', { configKeys: Object.keys(config || {}) });

  ctx.effect(() => () => {
    runtime.logger.log('plugin/dispose', {});
  });

  const disposeAll = mountSubsystems(ctx, runtime, [
    { id: 'tools', setup: (c, r) => registerStatusTools(c, r) },
    { id: 'memory-tools', setup: (c, r) => registerMemoryTools(c, r) },
    { id: 'dev-server-tools', setup: (c, r) => registerDevServerTools(c, r) },
    { id: 'skills', setup: (c, r) => registerSkills(c, r) },
    { id: 'events', setup: (c, r) => registerHostEvents(c, r) },
    { id: 'guards', setup: (c, r) => registerGuardBus(c, r) },
    {
      id: 'host-settings',
      setup: (c, r) => {
        // 宿主设置服务只承载少量开关；天工自己的 settings.json 仍是权威存储。
        const result = registerHostSettings(c, r);
        if (!result.registered) r.logger.log('settings/skipped', { reason: result.reason });
        return () => {};
      }
    },
    {
      id: 'console',
      setup: (c, r) => {
        const disposeOps = registerBaseConsoleOps(r);
        const disposeInsights = registerInsightConsoleOps(c, r);
        const disposeCost = registerCostConsoleOps(r);
        const disposeDevServers = registerDevServerConsoleOps(r);
        const disposeMemoryConsole = registerMemoryConsoleOps(r);
        const disposeRoute = registerConsoleRoute(c, r);
        return () => {
          disposeRoute();
          disposeMemoryConsole();
          disposeDevServers();
          disposeCost();
          disposeInsights();
          disposeOps();
        };
      }
    },
    { id: 'files-console', setup: (c, r) => registerFileConsoleOps(r, c) },
    // 编队任务板与上下文时间线（C06 / C04）：只读快照，取不到时由操作自身降级。
    { id: 'fleet-context-console', setup: (c, r) => registerFleetContextConsoleOps(r, c) },
    // Sculta 3D（E08）：只做入口探测、调用计划与输出解析，不代跑外部引擎。
    { id: 'sculta-console', setup: (c, r) => registerScultaConsoleOps(r, c) },
    // 项目策略与脱敏诊断（B10 / G04）：只读操作，独立装配；失败不拖垮其它控制台操作。
    { id: 'policy-console', setup: (c, r) => registerPolicyConsoleOps(r) },
    { id: 'roles', setup: (c, r) => registerRoleConsoleOps(c, r) },
    {
      id: 'memory-maintenance',
      setup: (c, r) => {
        const disposeOps = registerMaintenanceConsoleOps(r);
        let disposeTimer = () => {};
        try {
          c.inject(['timer'], (scoped) => {
            disposeTimer = scheduleMemoryMaintenance(r, scoped.timer);
          });
        } catch (error) {
          r.logger.log('memory/maintenance-timer-unavailable', { error: String(error && error.message ? error.message : error) });
        }
        return () => {
          try {
            disposeTimer();
          } catch {
            // 定时器清理失败不阻断其它资源回收
          }
          disposeOps();
        };
      }
    },
    {
      id: 'evolution',
      setup: (c, r) => {
        // 没有演进设置或总开关关闭时不装配：既不开定时器，也不暴露控制台操作。
        if (!evolutionAvailable(r)) {
          r.logger.log('evolution/skipped', { reason: 'evolution_settings_off' });
          return undefined;
        }
        const disposeOps = registerEvolutionConsoleOps(c, r);
        // 复审与硬约束操作（H06 / H03）：整组复审、规则补丁与守卫选项。
        // 装配失败不拖垮确定性挖掘与收件箱，单独记录诊断。
        let disposeReview = () => {};
        try {
          disposeReview = registerReviewConsoleOps(r);
        } catch (error) {
          r.logger.log('evolution/review-ops-unavailable', { error: String(error && error.message ? error.message : error) });
        }
        // 语义提炼回合（H05）的创建/回收入口；装配失败不拖垮确定性挖掘与收件箱。
        let disposeSemantic = () => {};
        try {
          disposeSemantic = registerSemanticConsoleOps(r);
        } catch (error) {
          r.logger.log('evolution/semantic-ops-unavailable', { error: String(error && error.message ? error.message : error) });
        }
        // 排程依赖宿主的 timer 服务；服务缺失时只保留手动入口，不报装配失败。
        let disposeTimer = () => {};
        try {
          c.inject(['timer'], (scoped) => {
            disposeTimer = scheduleEvolution(r, scoped.timer);
          });
        } catch (error) {
          r.logger.log('evolution/timer-unavailable', { error: String(error && error.message ? error.message : error) });
        }
        // 真实执行引擎（H05 引擎）：把语义提炼回合接到宿主的 agents 服务。
        // 服务缺失或装配失败时只保留手动入口，不拖垮确定性挖掘、收件箱与排程。
        let disposeEngine = () => {};
        try {
          disposeEngine = installEvolveEngine(c, r);
        } catch (error) {
          r.logger.log('evolution/engine-unavailable', { error: String(error && error.message ? error.message : error) });
        }
        // agents 服务可能比本插件晚就绪：先按「不可用」记录状态，等它就绪后再装一次（与上面 timer 同一写法）。
        if (r.evolutionState && r.evolutionState.engineInstalled === false) {
          try {
            c.inject(['agents'], (scoped) => {
              disposeEngine = installEvolveEngine(scoped, r);
            });
          } catch (error) {
            r.logger.log('evolution/engine-inject-unavailable', { error: String(error && error.message ? error.message : error) });
          }
        }
        r.logger.log('evolution/mounted', {});
        return () => {
          try {
            const pending = disposeEngine();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch {
            // 引擎卸载失败不阻断其它资源回收
          }
          try {
            disposeTimer();
          } catch {
            // 定时器清理失败不阻断其它资源回收
          }
          try {
            disposeSemantic();
          } catch {
            // 语义操作注销失败同样保持 Fail-Open
          }
          try {
            disposeReview();
          } catch {
            // 复审操作注销失败同样保持 Fail-Open
          }
          try {
            disposeOps();
          } catch {
            // 操作注销失败同样保持 Fail-Open
          }
        };
      }
    },
    { id: 'prompt', setup: (c, r) => registerPromptSections(c, r) }
  ]);

  ctx.effect(() => () => {
    try {
      disposeAll();
    } catch {
      // 保持 Fail-Open
    }
  });
}

/** 记录子系统装配结果的轻量状态机，供诊断工具与日志读取。 */
function createSubsystemStatus() {
  const ready = new Set();
  const failed = new Map();
  return {
    markReady(id) {
      ready.add(id);
      failed.delete(id);
    },
    markFailed(id, error) {
      failed.set(id, String(error && error.message ? error.message : error));
    },
    snapshot() {
      return {
        ready: [...ready].sort(),
        failed: [...failed.entries()].map(([id, message]) => ({ id, message })).sort((a, b) => a.id.localeCompare(b.id))
      };
    }
  };
}
