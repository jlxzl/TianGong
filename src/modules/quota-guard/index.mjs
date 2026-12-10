/**
 * Quota Guard 模块导出入口（遵循天工多模块注册协议）
 */

import { resolveEffectiveHookCtx } from './helpers.mjs';
import { handlePreToolUse } from './pre-tool-use.mjs';
import { handlePreInvocation } from './pre-invocation.mjs';
import { handleStop } from './stop.mjs';

function withResolvedPolicy(handler) {
  return (payload, ctx) => handler(payload, resolveEffectiveHookCtx(payload, ctx));
}

export const quotaGuardModule = Object.freeze({
  id: 'quotaGuard',
  name: '额度守卫',
  handlers: {
    PreToolUse: withResolvedPolicy(handlePreToolUse),
    PreInvocation: withResolvedPolicy(handlePreInvocation),
    Stop: withResolvedPolicy(handleStop)
  }
});
