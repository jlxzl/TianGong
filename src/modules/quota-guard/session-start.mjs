/**
 * Quota Guard - SessionStart 处理器
 * 每场新会话启动时注入 1 条极短纯 systemMessage（严格不带 metadata）同步最新角色模型表与编排开关
 */

import { formatRoleTableText } from './helpers.mjs';

export function handleSessionStart(payload, ctx) {
  const { settings } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};

  const message = formatRoleTableText(settings);
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message
        }
      }
    ]
  };
}
