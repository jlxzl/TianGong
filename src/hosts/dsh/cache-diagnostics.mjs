/**
 * DSH 缓存诊断：只看按日汇总的缓存读写 token，判断命中率变化。
 *
 * 事实与推断严格分开：
 * - 事实：inputTokens / cacheReadTokens / cacheWriteTokens 的日汇总、命中率与降幅。
 * - 推断：命中率突降的可能原因（冷启动、切模型、规则或工具前缀变化、压缩、上游淘汰），
 *   一律放在 inference 下并附 basis，并明确标注「推断」，不能当成已确认结论。
 *
 * 本模块是纯函数：不读磁盘、不联网、不依赖第三方包，也不估算节省或浪费的金额。
 */

/** 命中率相对下降阈值（超过该比例才可能是突降）。 */
export const DROP_RATIO_THRESHOLD = 0.3;
/** 判断突降的最少丢失缓存读 token 数（绝对量太小不做结论）。 */
export const DROP_MIN_LOST_TOKENS = 1000;

const HIT_RATIO_BASIS = '缓存命中率 = cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)';
const DROP_BASIS = '与前一日相比命中率相对下降超过 30% 且丢失的缓存读 token 超过 1000 时记一次 drop';
const INFERENCE_NOTE = '以下均为推断，不是事实；本模块只按日汇总 token，不能确认具体原因';

function toTokenCount(value) {
  if (value === null || value === undefined || typeof value === 'object' || typeof value === 'boolean') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return 0;
  return Number(Number(value).toFixed(digits));
}

/** 只取三段输入侧 token；输出 token 不参与命中率口径。 */
function factsOf(value) {
  const source = value && typeof value === 'object' ? value : {};
  const inputTokens = toTokenCount(source.inputTokens);
  const cacheReadTokens = toTokenCount(source.cacheReadTokens);
  const cacheWriteTokens = toTokenCount(source.cacheWriteTokens);
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokens: inputTokens + cacheReadTokens + cacheWriteTokens
  };
}

function addFacts(target, facts) {
  target.inputTokens += facts.inputTokens;
  target.cacheReadTokens += facts.cacheReadTokens;
  target.cacheWriteTokens += facts.cacheWriteTokens;
  target.promptTokens += facts.promptTokens;
  return target;
}

function hitRatioOf(facts) {
  return facts.promptTokens > 0 ? round(facts.cacheReadTokens / facts.promptTokens) : 0;
}

function normalizeDays(days) {
  return (Array.isArray(days) ? days : [])
    .filter((day) => day && typeof day === 'object' && typeof day.date === 'string' && day.date)
    .map((day) => ({ date: day.date, ...factsOf(day) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function buildInference(drops, byDay) {
  const indexByDate = new Map(byDay.map((day, index) => [day.date, index]));
  const items = drops.map((drop) => {
    const index = indexByDate.get(drop.date);
    const previous = index > 0 ? byDay[index - 1] : null;
    const causes = [
      {
        cause: 'session_restart_or_idle',
        label: '冷启动或闲置后缓存过期',
        basis: `按日聚合看不到会话开始与闲置间隔；新会话、宿主重启或超过缓存 TTL 都会让前缀重建${
          previous ? `（前一日命中率 ${previous.hitRatio}）` : ''
        }（推断）`,
        certainty: '推断'
      },
      {
        cause: 'model_switch',
        label: '切换模型',
        basis: '按日聚合看不到当日是否切换模型；需核对 request/header 的 provider 与 model 是否变化（推断）',
        certainty: '推断'
      },
      {
        cause: 'rule_or_tool_change',
        label: '规则、技能或工具前缀变化',
        basis: '规则、技能、工具或 MCP 配置变化会改写系统提示前缀；需核对 system-prompt/assemble 与前缀指纹（推断）',
        certainty: '推断'
      },
      {
        cause: 'compaction',
        label: '上下文压缩',
        basis: '压缩会重排历史前缀；需核对压缩点与会话事件（推断）',
        certainty: '推断'
      },
      {
        cause: 'upstream_eviction',
        label: '上游缓存淘汰',
        basis: '本地数据无法确认上游是否淘汰缓存或触发重试，只能列为可能原因（推断）',
        certainty: '推断'
      }
    ];
    return {
      date: drop.date,
      dropRatio: drop.dropRatio,
      tokensLost: drop.tokensLost,
      causes
    };
  });

  return {
    note: INFERENCE_NOTE,
    basis: '按日聚合缺少会话、模型切换与规则指纹信息；候选原因须结合会话事件与 request/header 核对',
    items
  };
}

/**
 * 只基于 inputTokens / cacheReadTokens / cacheWriteTokens 与按日序列分析缓存。
 * @param {object} overview insights.mjs 的 buildUsageOverview 结果（totals 与 days 必须带三段 token）
 * @returns {{
 *   hitRatio: number,
 *   totals: object,
 *   byDay: Array<object>,
 *   drops: Array<{date: string, from: number, to: number, dropRatio: number, tokensLost: number}>,
 *   basis: object,
 *   inference: object
 * }}
 */
export function analyzeCache(overview = null) {
  const source = overview && typeof overview === 'object' ? overview : {};
  const days = normalizeDays(source.days);
  let totals = factsOf(source.totals);
  if (totals.promptTokens === 0 && days.length > 0) {
    totals = days.reduce((acc, day) => addFacts(acc, day), {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      promptTokens: 0
    });
  }

  const byDay = [];
  const drops = [];
  let previous = null;
  for (const day of days) {
    const ratio = hitRatioOf(day);
    const active = day.promptTokens > 0;
    // 只有两日都有用量时命中率差值才有意义，避免把「当天没用量」误读成命中率暴跌
    const delta = previous && previous.active && active ? round(ratio - previous.hitRatio) : null;
    byDay.push({
      date: day.date,
      hitRatio: ratio,
      delta,
      active,
      inputTokens: day.inputTokens,
      cacheReadTokens: day.cacheReadTokens,
      cacheWriteTokens: day.cacheWriteTokens,
      promptTokens: day.promptTokens
    });
    if (previous && previous.active && active && previous.hitRatio > 0) {
      const dropRatio = round((previous.hitRatio - ratio) / previous.hitRatio);
      const tokensLost = Math.max(0, previous.cacheReadTokens - day.cacheReadTokens);
      if (dropRatio > DROP_RATIO_THRESHOLD && tokensLost > DROP_MIN_LOST_TOKENS) {
        drops.push({ date: day.date, from: previous.hitRatio, to: ratio, dropRatio, tokensLost });
      }
    }
    previous = { hitRatio: ratio, active, cacheReadTokens: day.cacheReadTokens };
  }

  return {
    hitRatio: hitRatioOf(totals),
    totals,
    byDay,
    drops,
    basis: { hitRatio: HIT_RATIO_BASIS, drop: DROP_BASIS },
    inference: buildInference(drops, byDay)
  };
}
