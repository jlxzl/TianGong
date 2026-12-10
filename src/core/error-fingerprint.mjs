/**
 * 天工（TianGong）报错文本归一化与指纹计算模块（Hook 与 Sidecar 共用）
 * 零第三方依赖，严格禁引数据库与配置模块，仅依赖 Node 内置加密模块，全链路 Fail-Open
 */

import { createHash } from 'node:crypto';

export const MAX_NORMALIZED_ERROR_CHARS = 400;

/**
 * 统一错误信号匹配正则，供摩擦采集器（C6）与通道 F 记忆召回（D1）共用
 */
export const ERROR_SIGNAL_RE = /(error|exception|失败|failed|errno|exit code [1-9]|non-zero)/i;

// ANSI 转义序列（线性匹配，防 ReDoS）
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_DCS_RE = /\u001b[PX^_][^\u001b]*(?:\u001b\\|$)/g;
const ANSI_CSI_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\u001b(?:[()#][A-Za-z0-9]|[@-Z\\-_])/g;

// 控制字符（保留空格、制表符、换行与回车，供后续空白合并）
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

// Windows 盘符绝对路径（兼容可选 file:/// 前缀，不吞行列号冒号与引号/括号边界）
const WIN_ABS_PATH_RE = /(^|[\s('"\[{<,;:=])(?:file:\/\/\/)?[a-z]:[\\/][^\s'"`()\[\]{}<>,;:|*?]*/g;

// POSIX 绝对路径（支持多段路径与标准根目录单段，兼容可选 file:// 前缀，避免误伤 HTTP URL 与 CMD 开关如 /s /q）
const POSIX_KNOWN_ROOTS =
  'usr|home|tmp|var|etc|opt|mnt|root|proc|sys|dev|bin|sbin|lib|lib64|users|private|volumes|applications|library';
const POSIX_SEG = `[^\\s/'"\`()\\[\\]{}<>,;:|*?]+`;
const POSIX_SEG_OPT = `[^\\s/'"\`()\\[\\]{}<>,;:|*?]*`;
const POSIX_ABS_PATH_RE = new RegExp(
  `(^|[\\s('"\\[{<,;:=])(?:file:\\/\\/)?\\/(?:(?:${POSIX_SEG}\\/+)+${POSIX_SEG_OPT}|(?:${POSIX_KNOWN_ROOTS})(?=$|[\\s'"\`()\\[\\]{}<>,;:|*?]))`,
  'g'
);

// 十六进制字面量（0x...）
const HEX_LITERAL_RE = /\b0x[0-9a-f]+\b/g;

// 标准 UUID（8-4-4-4-12）
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;

// ISO-8601 时间戳（已小写化，兼容 T/空格分隔、小数秒与时区偏移）
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:z|[+-]\d{2}:?\d{2})?\b/g;

// 独立 10 位或 13 位 epoch 时间戳（避免破坏小数部分）
const EPOCH_TIMESTAMP_RE = /(?<![a-z0-9.])(?:\d{13}|\d{10})(?![a-z0-9.])/g;

// 连续 >=8 位十六进制串（使用字母数字边界，兼容下划线/符号分隔的 hash token，不误伤含 g-z 的英文单词）
const LONG_HEX_ID_RE = /(?<![a-z0-9])[0-9a-f]{8,}(?![a-z0-9])/g;

// 显式行号与紧跟路径后的行列号
const LINE_NUMBER_RE = /\bline \d+\b/g;
const PATH_LINE_COL_RE = /(<path>):\d+:\d+\b/g;

/**
 * 将任意输入安全转为字符串（Fail-Open）
 */
function coerceToText(rawText) {
  if (rawText === null || rawText === undefined) return '';
  if (typeof rawText === 'string') return rawText;
  if (rawText instanceof Error) {
    return typeof rawText.stack === 'string' && rawText.stack
      ? rawText.stack
      : String(rawText.message || '');
  }
  return String(rawText);
}

/**
 * 按字符上限安全截断（不劈开 UTF-16 代理对）
 */
function safeTruncateChars(text, maxChars) {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const curr = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end).trimEnd();
}

/**
 * 归一化报错文本：
 * 1. 去除 ANSI 转义与控制字符、统一小写、合并连续空白；
 * 2. 替换 Windows/POSIX 绝对路径、0x 十六进制、UUID；
 * 3. 替换 ISO-8601 时间戳、10/13 位 epoch、>=8 位十六进制串及行号；
 * 4. 再次合并空白并截断至前 400 字符。
 */
export function normalizeErrorText(rawText) {
  try {
    const source = coerceToText(rawText);
    if (!source) return '';

    let text = source
      .replace(ANSI_OSC_RE, '')
      .replace(ANSI_DCS_RE, '')
      .replace(ANSI_CSI_RE, '')
      .replace(ANSI_ESC_RE, '')
      .replace(CONTROL_CHAR_RE, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) return '';

    // 路径归一化（先于时间与 ID，避免路径内含日期/哈希被拆碎）
    text = text.replace(WIN_ABS_PATH_RE, '$1<path>');
    text = text.replace(POSIX_ABS_PATH_RE, '$1<path>');

    // 精确格式令牌：0x 十六进制 -> UUID -> 时间 -> >=8 位十六进制串
    text = text.replace(HEX_LITERAL_RE, '<hex>');
    text = text.replace(UUID_RE, '<id>');
    text = text.replace(ISO_TIMESTAMP_RE, '<time>');
    text = text.replace(EPOCH_TIMESTAMP_RE, '<time>');
    text = text.replace(LONG_HEX_ID_RE, '<id>');

    // 行号归一化
    text = text.replace(LINE_NUMBER_RE, 'line <n>');
    text = text.replace(PATH_LINE_COL_RE, '$1:<n>:<n>');

    text = text.replace(/\s+/g, ' ').trim();
    if (!text) return '';

    return safeTruncateChars(text, MAX_NORMALIZED_ERROR_CHARS);
  } catch {
    return '';
  }
}

/**
 * 计算归一化报错文本的稳定指纹（sha256 前 16 位十六进制；空文本返回空串）
 */
export function computeErrorFingerprint(rawText) {
  try {
    const normalized = normalizeErrorText(rawText);
    if (!normalized) return '';
    return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}
