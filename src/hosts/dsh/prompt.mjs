/**
 * DSH 常驻提示词：只放「每一轮都必须知道」的宿主事实与行为协议。
 *
 * 规则来源分三档：
 * - 常驻 section（本文件）：宿主身份、共享数据位置、分工与收尾红线、记忆与开发服务器协议；
 * - 按需注入（hooks.mjs）：蓝图、审查、实机验证、接力等用时才给的细则；
 * - 项目文件：由宿主 agent-instructions 读取项目 AGENTS.md，天工不重复注入。
 */

import { RESIDENT_RULES } from './content/resident-rules.mjs';

const RESIDENT_SECTION_NAME = 'tiangong:dsh-resident';
const RESIDENT_ORDER = 9700;

function residentText(version) {
  const header = `天工（TianGong）DSH 版 v${version}`;
  return `${RESIDENT_RULES.alwaysOn}\n\n（${header}；本段由天工插件常驻，细则按需注入。）`;
}

export function registerPromptSections(ctx, runtime) {
  const disposers = [];
  const settings = runtime.settings();
  const disabled = settings && settings.enabled === false;
  const suppressed = runtime.host && runtime.host.residentSection === false;

  if (!disabled && !suppressed) {
    const version = runtime.host.versions.plugin;
    disposers.push(ctx.systemPrompt.section({
      name: RESIDENT_SECTION_NAME,
      order: RESIDENT_ORDER,
      text: residentText(version)
    }));
    runtime.logger.log('prompt/resident-ready', { chars: RESIDENT_RULES.alwaysOn.length });
  } else {
    runtime.logger.log('prompt/resident-skipped', { disabled: Boolean(disabled) });
  }

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}
