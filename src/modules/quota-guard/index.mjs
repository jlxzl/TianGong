/**
 * Quota Guard 模块导出入口（遵循天工多模块注册协议）
 */

import { handleSessionStart } from './session-start.mjs';
import { handlePreToolUse } from './pre-tool-use.mjs';
import { handlePreInvocation } from './pre-invocation.mjs';
import { handleStop } from './stop.mjs';

export const quotaGuardModule = Object.freeze({
  id: 'quotaGuard',
  name: '额度守卫',
  handlers: {
    SessionStart: handleSessionStart,
    PreToolUse: handlePreToolUse,
    PreInvocation: handlePreInvocation,
    Stop: handleStop
  }
});
