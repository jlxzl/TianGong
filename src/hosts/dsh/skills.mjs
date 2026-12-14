/**
 * DSH 技能注册：把随包技能正文注册进 ctx.skills。
 *
 * 约定：
 * - 单项注册失败只记诊断日志，不影响其它技能；
 * - 宿主没有 skills 服务时返回空 disposer，不阻断插件装配（Fail-Open）；
 * - 返回的 disposer 逆序注销，单项注销失败不向上抛。
 */

import { DSH_SKILLS } from './content/skills.mjs';

function safeLog(runtime, kind, payload) {
  try {
    const logger = runtime && runtime.logger;
    if (logger && typeof logger.log === 'function') logger.log(kind, payload);
  } catch {
    // 记日志失败不影响注册结果
  }
}

/**
 * 取 skills 服务：优先 ctx.skills（Cordis 服务属性），其次 ctx.get('skills')。
 * 两条都拿不到可用 register 时返回 null。
 */
export function resolveSkillsService(ctx) {
  if (!ctx) return null;
  try {
    const direct = ctx.skills;
    if (direct && typeof direct.register === 'function') return direct;
  } catch {
    // 属性访问异常时回退到 ctx.get
  }
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('skills') : undefined;
    if (service && typeof service.register === 'function') return service;
  } catch {
    // 服务未就绪时按不可用处理
  }
  return null;
}

export function registerSkills(ctx, runtime) {
  const skills = resolveSkillsService(ctx);
  if (!skills) {
    safeLog(runtime, 'skills/unavailable', { total: DSH_SKILLS.length });
    return () => {};
  }

  const disposers = [];
  let registered = 0;
  for (const skill of DSH_SKILLS) {
    try {
      const dispose = skills.register({
        name: skill.name,
        description: skill.description,
        content: skill.content
      });
      if (typeof dispose === 'function') disposers.push(dispose);
      registered += 1;
    } catch (error) {
      safeLog(runtime, 'skills/register-failed', {
        name: skill.name,
        error: String(error && error.message ? error.message : error)
      });
    }
  }
  safeLog(runtime, 'skills/registered', { registered, total: DSH_SKILLS.length });

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 单项注销失败不阻断其它技能回收
      }
    }
  };
}
