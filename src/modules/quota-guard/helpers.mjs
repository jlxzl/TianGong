/**
 * 额度守卫模块辅助函数：逃生口检测、角色模型表格式化、角色名推断与收尾状态判定
 */

import { formatModelLabel } from '../../core/models.mjs';
import { getStateKey } from '../../core/state.mjs';

/**
 * 检测用户输入是否包含指定逃生口标签（如 #allow-3p / #force / #continue / #skip-review）
 * 兼容中文紧邻（如 "请继续#force"），同时避免误匹配前缀子串（如 #forced）
 */
export function hasEscapeHatch(lastUserInput, tag) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  const escaped = String(tag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) return false;
  const re = new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'i');
  return re.test(lastUserInput);
}

/**
 * 根据 worker 命名规范推断角色模型（带严格分隔边界，避免误匹配 fixtures / visualizer）
 */
export function inferRoleModelByName(workerName, roles) {
  const name = String(workerName || '').trim().toLowerCase();
  if (!name || !roles) return '';
  if (/^visual(?:$|[-_\d])|[-_]visual(?:$|[-_\d])|visual[-_]?review/i.test(name)) {
    return roles.visualReviewer || '';
  }
  if (/^review(?:er)?(?:$|[-_\d])|[-_]review(?:er)?(?:$|[-_\d])/i.test(name)) {
    return roles.codeReviewer || '';
  }
  if (/^fix(?:er)?(?:$|[-_\d])|[-_]fix(?:er)?(?:$|[-_\d])/i.test(name)) {
    return roles.fixer || '';
  }
  if (/^gate(?:$|[-_\d])|[-_]gate(?:$|[-_\d])|^verify(?:$|[-_\d])|verifier$/i.test(name)) {
    return roles.l2Worker || '';
  }
  return '';
}

/**
 * 格式化精简版「天工配置表」（用于 SessionStart 注入与 PreToolUse 提示，约 80-120 tokens）
 */
export function formatRoleTableText(settings) {
  const qg = settings.modules.quotaGuard;
  const r = qg.modelRouting.roles;
  const sw = qg.swarmWorkflow;
  const lines = [
    '【天工实时配置表】Swarm 各角色模型与编排策略（以本表为准，勿硬编码）：',
    `- L1攻坚: ${r.l1Core} | 代码审查员: ${r.codeReviewer} | 视觉审查员: ${r.visualReviewer}`,
    `- L2实施: ${r.l2Worker} | Fixer: ${r.fixer} | monitor: ${r.monitor}`,
    `- 自动审改LOOP: ${sw.autoReviewLoopEnabled ? '开启' : '关闭'} | 自动monitor: ${sw.autoMonitorEnabled ? '开启' : '关闭'} | 最大审改轮次: ${sw.maxReviewRounds} | L2升级上限: ${sw.escalationRetryLimit} 轮`
  ];
  return lines.join('\n');
}

export function buildThirdPartyWindDownReason(targetModel) {
  return [
    `【天工禁切 3P 防护】已拦截切换至第三方池模型 "${targetModel}"。`,
    '严禁擅自切往 Claude / GPT 池救急；若当前 Gemini 配额见底，请立即转入安全自动收尾硬顺序：',
    '1. 停止派发新 worker（禁止 swarm add）；',
    '2. 通知在途 worker 立即把当前小步落盘并提交；',
    '3. 逐个核对 git status 确认无未保存改动后再安全 kill（未合并或卡死分支保留并在 .claude/execution-board.md 标注）；',
    '4. 写入进展/基线/剩余清单/验收命令至 .claude/execution-board.md，输出 5 行下轮冷启动开场白并停止。',
    '（如确需临时放行 3P 模型，请在用户消息中加入 #allow-3p。）'
  ].join('\n');
}

export function buildSwarmSoftFreezeMessage(fiveHourPct, thresholdPct) {
  return [
    `【天工低配额预警·只收不发】当前 Gemini 5h 剩余约 ${fiveHourPct}%（已触达 Swarm 停新活阈值 ≤ ${thresholdPct}%）。`,
    '请立即切换为「只收不发」模式：禁止再新增 worker 或开启新大阶段；通知在途 worker 完成当前最小原子步骤后立刻落盘提交并等待收尾（如用户希望本周期跳过限制，请在消息中加入 #continue）。'
  ].join('\n');
}

export function buildHardWindDownMessage({ isSwarm, reasons }) {
  const modeLabel = isSwarm ? '活跃 Swarm' : '单会话';
  const steps = isSwarm
    ? '1) 立即停止新派工；2) 通知在途 worker 立刻落盘并提交当前小步；3) 逐个核对 git status 确认安全后再 kill（未合并/卡死的保留分支并在交接板标注，严禁盲杀丢代码）；4) 写入 .claude/execution-board.md 并输出 5 行下轮开场白后停止。'
    : '1) 立即收口当前最小原子改动并提交或暂存；2) 核对 git status；3) 将进展、基线 commit、剩余清单与验收命令写入 .claude/execution-board.md；4) 输出 5 行下轮冷启动开场白并立即停止。';
  return [
    `【天工低配额强收尾】（${modeLabel}）${reasons.join('，')}。`,
    `严禁切往 3P 池，请立刻执行安全收尾硬顺序：${steps}`,
    '（如用户确认要在极低余额下继续，请在消息中加入 #continue。）'
  ].join('\n');
}

function isStoredCycleStillActive(record, now) {
  if (!record) return false;
  const storedReset = Number(record.resetTimeMs || 0);
  if (storedReset > 0) {
    return now < storedReset;
  }
  return now - Number(record.ts || 0) <= 6 * 60 * 60 * 1000;
}

/**
 * 检查当前会话是否已在未过期的同周期内触发过强收尾（避免 5h 与周限额先后触线重复注入）
 */
export function hasActiveHardWindDown(conversationId, _quotaSnapshot, { dataDir, now = Date.now() } = {}) {
  const record = getStateKey(`${conversationId}::windDownHard`, { dataDir, now });
  return isStoredCycleStillActive(record, now);
}

/**
 * 判断 Swarm 会话当前是否处于本周期低配额收尾或只收不发态（供 Stop 门禁避让）
 */
export function isConversationInWindDown(
  conversationId,
  quotaSnapshot,
  qg,
  { dataDir, now = Date.now(), includeSoftFreeze = false } = {}
) {
  const fiveHour = quotaSnapshot?.fiveHour;
  const weekly = quotaSnapshot?.weekly;

  // 1) 实时新鲜采样检查：Swarm Stop 门禁纳入 5% 软冻结线，避免与规则 5 禁新派工矛盾
  const fiveHourThreshold = includeSoftFreeze
    ? Math.max(qg.quota.swarm5hSoftFreezePct, qg.quota.swarm5hHardWindDownPct)
    : qg.quota.swarm5hHardWindDownPct;

  if (fiveHour?.fresh && fiveHour.remainingPct <= fiveHourThreshold) {
    return true;
  }
  if (weekly?.fresh && weekly.remainingPct <= qg.quota.weeklyWindDownPct) {
    return true;
  }

  // 2) 检查本周期已记录的强收尾 / 软冻结标记
  if (hasActiveHardWindDown(conversationId, quotaSnapshot, { dataDir, now })) {
    return true;
  }
  if (includeSoftFreeze) {
    const softRecord = getStateKey(`${conversationId}::windDownSoft`, { dataDir, now });
    if (isStoredCycleStillActive(softRecord, now)) {
      return true;
    }
  }
  return false;
}

export function formatShortModelDisplay(modelId) {
  return formatModelLabel(modelId) || String(modelId || '');
}
