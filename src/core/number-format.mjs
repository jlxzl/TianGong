/**
 * 天工（TianGong）统一数字显示格式化模块（零第三方依赖，Node 与浏览器共用）
 *
 * 支持两套可切换方案：
 * - `'en'`（默认）：国际三位制（千分位逗号 1,000 与 k/K / M / B 缩略）
 * - `'zh'`：中文万进制（四位分节 1,0000 与 万 / 亿 / 万亿 缩略）
 */

export const NUMBER_FORMAT_MODES = Object.freeze(['en', 'zh']);
export const DEFAULT_NUMBER_FORMAT = 'en';

let activeNumberFormatMode = DEFAULT_NUMBER_FORMAT;

/**
 * 校验并规范化数字显示格式枚举值
 */
export function sanitizeNumberFormat(raw, fallback = DEFAULT_NUMBER_FORMAT) {
  if (raw === 'zh' || raw === 'en') return raw;
  return fallback === 'zh' ? 'zh' : DEFAULT_NUMBER_FORMAT;
}

/**
 * 读取当前运行期全局数字显示格式（主要用于前端视图热切换）
 */
export function getNumberFormatMode() {
  return activeNumberFormatMode;
}

/**
 * 更新当前运行期全局数字显示格式，返回是否发生变化
 */
export function setNumberFormatMode(mode) {
  const next = sanitizeNumberFormat(mode, DEFAULT_NUMBER_FORMAT);
  const changed = next !== activeNumberFormatMode;
  activeNumberFormatMode = next;
  return changed;
}

function resolveMode(mode) {
  return mode === undefined ? activeNumberFormatMode : sanitizeNumberFormat(mode, activeNumberFormatMode);
}

function toSafeNum(raw, fallback = 0) {
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function toRoundedInt(raw, fallback = 0) {
  const rounded = Math.round(toSafeNum(raw, fallback));
  return rounded === 0 ? 0 : rounded;
}

/**
 * 按每 4 位插入逗号格式化非负整数字符串（中文万位分节，如 1234567 -> 123,4567）
 */
function groupEveryFourDigits(digits) {
  if (digits.length <= 4) return digits;
  const parts = [];
  for (let end = digits.length; end > 0; end -= 4) {
    const start = Math.max(0, end - 4);
    parts.push(digits.slice(start, end));
  }
  parts.reverse();
  return parts.join(',');
}

/**
 * 精确整数格式化：
 * - en: 三位千分位（1,234,567）
 * - zh: 四位万分位（123,4567）
 */
export function formatExactInt(raw, mode) {
  const n = toRoundedInt(raw, 0);
  if (resolveMode(mode) === 'zh') {
    const sign = n < 0 ? '-' : '';
    const digits = String(Math.abs(n));
    return `${sign}${groupEveryFourDigits(digits)}`;
  }
  return n.toLocaleString('en-US');
}

/**
 * 常规 Token 数量格式化（各上下文视图、总览卡片、协作视图、树图、时间线共用）
 */
export function formatTokens(raw, mode) {
  const n = toRoundedInt(raw, 0);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (resolveMode(mode) === 'zh') {
    if (abs < 10_000) return `${n}`;
    if (abs < 999_500) return `${sign}${(abs / 10_000).toFixed(1)}万`;
    if (abs < 99_950_000) return `${sign}${Math.round(abs / 10_000)}万`;
    if (abs < 999_995_000_000) return `${sign}${(abs / 100_000_000).toFixed(2)}亿`;
    return `${sign}${(abs / 1_000_000_000_000).toFixed(2)}万亿`;
  }
  if (abs < 1_000) return `${n}`;
  if (abs < 99_950) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  if (abs < 999_500) return `${sign}${Math.round(abs / 1_000)}k`;
  if (abs < 999_995_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs < 1_000_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)}B`;
  return `${sign}${abs.toExponential(2)}`;
}

/**
 * 紧凑 Token 数量格式化（用于总览柱状图刻度、柱顶数值、狭小副标题）
 */
export function formatTokensCompact(raw, mode) {
  const n = toRoundedInt(raw, 0);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (resolveMode(mode) === 'zh') {
    if (abs < 10_000) return `${n}`;
    if (abs < 999_500) return `${sign}${(abs / 10_000).toFixed(1)}万`;
    if (abs < 99_950_000) return `${sign}${Math.round(abs / 10_000)}万`;
    if (abs < 9_950_000_000) return `${sign}${(abs / 100_000_000).toFixed(1)}亿`;
    if (abs < 999_500_000_000) return `${sign}${Math.round(abs / 100_000_000)}亿`;
    return `${sign}${(abs / 1_000_000_000_000).toFixed(1)}万亿`;
  }
  if (abs < 1_000) return `${n}`;
  if (abs < 99_950) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  if (abs < 999_500) return `${sign}${Math.round(abs / 1_000)}k`;
  if (abs < 9_950_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs < 999_500_000) return `${sign}${Math.round(abs / 1_000_000)}M`;
  return `${sign}${(abs / 1_000_000_000).toFixed(1)}B`;
}

/**
 * 额度周期/检查点紧凑 Token 格式化（用于左侧栏额度历史视图）
 */
export function formatQuotaCompactTokens(raw, mode) {
  const tokens = toSafeNum(raw, 0);
  if (tokens <= 0) return '0';
  if (resolveMode(mode) === 'zh') {
    if (tokens >= 1e12) return `${(tokens / 1e12).toFixed(2)}万亿`;
    if (tokens >= 1e8) return `${(tokens / 1e8).toFixed(2)}亿`;
    if (tokens >= 1e4) return `${(tokens / 1e4).toFixed(1)}万`;
    return String(Math.round(tokens));
  }
  if (tokens >= 1e9) return `${(tokens / 1e9).toFixed(2)}B`;
  if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`;
  if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(1)}K`;
  return String(Math.round(tokens));
}

/**
 * 右侧会话概览卡 Token 格式化（小数值保留分节，大数值按模式缩略）
 */
export function formatOverviewTokens(raw, mode) {
  const n = Math.max(0, toRoundedInt(raw, 0));
  if (resolveMode(mode) === 'zh') {
    if (n >= 100_000_000) {
      const yi = n / 100_000_000;
      return `${yi >= 10 ? Math.round(yi) : Number(yi.toFixed(1))}亿`;
    }
    if (n >= 10_000) {
      const wan = n / 10_000;
      return `${wan >= 100 ? Math.round(wan) : Number(wan.toFixed(1))}万`;
    }
    return String(n);
  }
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (n >= 10_000) {
    const k = n / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return n.toLocaleString('en-US');
}

/**
 * 后端摘要行与里程碑紧凑计数（用于 session-detail 摘要拼装）
 */
export function formatCompactCount(raw, mode) {
  const n = toSafeNum(raw, 0);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (resolveMode(mode) === 'zh') {
    if (abs >= 100_000_000) return `${sign}${(abs / 100_000_000).toFixed(2)}亿`;
    if (abs >= 10_000) return `${sign}${(abs / 10_000).toFixed(1)}万`;
    return String(toRoundedInt(n, 0));
  }
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return String(toRoundedInt(n, 0));
}
