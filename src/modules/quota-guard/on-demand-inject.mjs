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
import { existsSync } from 'node:fs';
import { getBlueprintBinding, readBlueprint } from '../../core/blueprint.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { countTranscriptCompactions, getRelayBinding, readRelayState } from '../../core/relay.mjs';
import { buildSwarmPlaybookAnchor } from './blueprint-guard.mjs';
import {
  formatDailyReviewOverrideText,
  formatLiveVerificationOverrideText,
  formatSwarmRoleTableText,
  getDailyReviewMode,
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

  // 通道 A：Swarm 实时配表 + 次级手册与蓝图锚点（排除 monitor/narrator 及非 Swarm 子代理；仅 /swarm 指令、活跃 Swarm 会话或已绑定活跃蓝图/接力的主会话触发，压缩后自动重注防波间失忆）
  const eligibleForSwarmTable = !isMonitor && !isNarrator && (!isChild || selfKind === 'swarm_worker');
  if (eligibleForSwarmTable) {
    const triggeredByCommand = hasSwarmSlashCommand(lastUserInput);
    const stateKey = `${conversationId}::onDemandSwarmRoleTable`;
    const prev = getStateKey(stateKey, { dataDir, now });
    let hasBoundActivePlan = false;
    if (!isChild && !triggeredByCommand && !treeHasActiveSwarm) {
      const bpBinding = getBlueprintBinding(conversationId, { dataDir, now });
      if (bpBinding?.blueprintPath && existsSync(bpBinding.blueprintPath)) {
        const bp = readBlueprint(bpBinding.blueprintPath);
        if (bp && (bp.status === 'ready' || bp.status === 'executing' || bp.status === 'needs_confirmation')) {
          hasBoundActivePlan = true;
        }
      }
      if (!hasBoundActivePlan && prev) {
        // 曾经注入过 Swarm 配表的接力会话，在波间全员退役后压缩恢复时继续重注
        const relayBinding = getRelayBinding(conversationId, { dataDir, now });
        if (relayBinding?.statePath && existsSync(relayBinding.statePath)) {
          const rs = readRelayState(relayBinding.statePath);
          if (rs && rs.enabled && !rs.hardStopped && rs.mode === 'swarm') {
            hasBoundActivePlan = true;
          }
        }
      }
    }
    const shouldInjectSwarm = isChild
      ? triggeredByCommand
      : (triggeredByCommand || treeHasActiveSwarm || hasBoundActivePlan);

    if (shouldInjectSwarm) {
      const tableText = formatSwarmRoleTableText(settings);
      const playbookAnchor = !isChild ? buildSwarmPlaybookAnchor(payload, ctx) : '';
      const combinedText = playbookAnchor ? `${tableText}\n\n${playbookAnchor}` : tableText;
      const fingerprint = hashText(tableText);
      const compactionCount = !isChild
        ? countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now })
        : 0;
      const prevCompactions = Number(prev?.compactionCount || 0);
      const compactedSinceLastInject = Boolean(prev) && !isChild && compactionCount > prevCompactions;
      if (!prev || prev.fingerprint !== fingerprint || compactedSinceLastInject) {
        markStateKey(stateKey, { fingerprint, compactionCount }, { dataDir, now });
        const prefixNotice = compactedSinceLastInject
          ? `【天工压缩后锚点重注】检测到本会话已触发第 ${compactionCount} 次上下文压缩，重新注入 Swarm 配表、施工手册与蓝图路径：\n`
          : '';
        injectSteps.push({
          systemMessage: {
            systemMessage: `${prefixNotice}${combinedText}`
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

  // 通道 C：日常代码审查护卫非默认开关覆写声明（仅顶层主会话；默认双出口开启态零注入、零写盘）
  if (!isChild) {
    const drMode = getDailyReviewMode(settings);
    const drKey = `${conversationId}::onDemandDailyReviewMode`;
    const prevDr = getStateKey(drKey, { dataDir, now });
    const prevDrMode = typeof prevDr?.mode === 'string' ? prevDr.mode : '';

    if (drMode !== 'default') {
      if (prevDrMode !== drMode) {
        const overrideText = formatDailyReviewOverrideText(settings);
        if (overrideText) {
          markStateKey(drKey, { mode: drMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevDrMode && prevDrMode !== 'default') {
      markStateKey(drKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】日常代码审查护卫: 已恢复开启（含 git commit 与 Stop 双出口审查门禁，单次跳过 #skip-review）。'
        }
      });
    }
  }

  return injectSteps.length > 0 ? { injectSteps } : null;
}
