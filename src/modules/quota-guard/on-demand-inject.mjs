/**
 * Quota Guard - PreInvocation 按需配置注入器
 *
 * 取代无条件的 SessionStart 全局广播，将动态配置按职责拆为两条按需通道：
 * 1. Swarm 实时配表：仅在进入 /swarm 或活跃 Swarm 会话树时，于当轮模型推理前精准注入 1 次
 *    （按会话 ID + 配表指纹去重，会话中途修改面板配置可自动补推；普通单会话与无关子代理零打扰）
 * 2. 实机流程验证覆写声明：常驻规则第 7 节默认开启（含 Stop 门禁）且默认态完全静默；
 *    仅在面板关闭实机验证或关闭 Stop 门禁（以及中途从关闭恢复开启）时，向顶层主会话注入 1 行覆写声明
 */

import { createHash } from 'node:crypto';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import {
  formatLiveVerificationOverrideText,
  formatSwarmRoleTableText,
  getLiveVerificationMode
} from './helpers.mjs';

const SWARM_SLASH_RE = /(?:^|[\s(（【\[])\/swarm(?=$|[\s.,;:!?，。；：！？)）】\]])/i;

/**
 * 检测用户输入正文是否包含独立的 /swarm 斜杠指令（先剥离代码块与行内反引号防讨论误触发）
 */
export function hasSwarmSlashCommand(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  const stripped = lastUserInput
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
  return SWARM_SLASH_RE.test(stripped);
}

function hashText(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 评估本轮 PreInvocation 是否需要按需注入 Swarm 实时配表或实机流程验证非默认覆写声明
 */
export function evaluateOnDemandConfigInject(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  const isChild = Boolean(hierarchy?.self?.isChild);
  const isMonitor = Boolean(hierarchy?.self?.isMonitor);
  const isNarrator = Boolean(hierarchy?.self?.isNarrator);
  const selfKind = String(hierarchy?.self?.kind || '');
  const treeHasActiveSwarm = Boolean(hierarchy?.treeHasActiveSwarm);

  const injectSteps = [];

  // 通道 A：Swarm 实时配表（排除 monitor/narrator 及非 Swarm 子代理；仅 /swarm 指令或活跃 Swarm 会话触发）
  const eligibleForSwarmTable = !isMonitor && !isNarrator && (!isChild || selfKind === 'swarm_worker');
  if (eligibleForSwarmTable) {
    const triggeredByCommand = hasSwarmSlashCommand(lastUserInput);
    const shouldInjectSwarm = isChild
      ? triggeredByCommand
      : (triggeredByCommand || treeHasActiveSwarm);

    if (shouldInjectSwarm) {
      const tableText = formatSwarmRoleTableText(settings);
      const fingerprint = hashText(tableText);
      const stateKey = `${conversationId}::onDemandSwarmRoleTable`;
      const prev = getStateKey(stateKey, { dataDir, now });
      if (!prev || prev.fingerprint !== fingerprint) {
        markStateKey(stateKey, { fingerprint }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: tableText
          }
        });
      }
    }
  }

  // 通道 B：实机流程验证非默认开关覆写声明（仅顶层主会话；默认开启态零注入、零写盘）
  if (!isChild) {
    const mode = getLiveVerificationMode(settings);
    const stateKey = `${conversationId}::onDemandLiveVerifyMode`;
    const prev = getStateKey(stateKey, { dataDir, now });
    const prevMode = typeof prev?.mode === 'string' ? prev.mode : '';

    if (mode !== 'default') {
      if (prevMode !== mode) {
        const overrideText = formatLiveVerificationOverrideText(settings);
        if (overrideText) {
          markStateKey(stateKey, { mode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevMode && prevMode !== 'default') {
      // 会话中途由关闭/仅引导重新恢复默认开启态时，补发 1 行恢复声明
      markStateKey(stateKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】实机流程验证: 已恢复开启（含 Stop 兜底门禁；按常驻规则第 7 节执行，单次跳过 #skip-verify）。'
        }
      });
    }
  }

  return injectSteps.length > 0 ? { injectSteps } : null;
}
