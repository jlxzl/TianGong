/**
 * 天工（TianGong）确定性 CLI 与 MCP 文本输出公共契约底座
 * - 零第三方依赖，供 dist/mcp-server.mjs 与 dist/*-cli.mjs 共用
 * - 统一分层退出码（0 成功 / 1 错误 / 2 用法错误 / 3 带告警完成 / 4 需决策门禁禁盲目重试）
 * - 提供终端/机器状态行安全清洗（剥离 ANSI、控制字符与 Unicode Bidi 覆盖字符）
 * - 提供字符/Token 预算裁剪、预算外免截断告警与超长输出自动落盘防截断原语
 */

import { randomBytes } from 'node:crypto';
import { fstatSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_CLI_SPILL_BYTES = 9500;

export const CLI_EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  OK_WITH_WARNINGS: 3,
  NEEDS_DECISION: 4
});

export const CLI_OUTCOMES = Object.freeze({
  OK: 'ok',
  WARNINGS: 'warnings',
  NEEDS_DECISION: 'needs_decision',
  USAGE: 'usage',
  ERROR: 'error'
});

// 匹配 ANSI CSI / OSC / 2-byte ESC 转义序列
const ANSI_OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const ANSI_CSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1B[@-Z\\-_]/g;

// C0/C1 控制字符与 DEL（多行模式保留 \n；单行模式全量剥离）
const MULTILINE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;
const SINGLELINE_CTRL_RE = /[\x00-\x1F\x7F-\x9F]/g;

// Unicode 双向控制字符、零宽格式字符及 Tag 字符（防终端视觉伪造与隐藏注入）
const UNICODE_FORMAT_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

// 常见高置信日志报错/异常关键字（用于 MCP 日志预算外保底告警；npm ERR! 单独匹配避免 ! 后 \b 失效）
const ALERT_LOG_RE = /(?:\berr!(?![a-z0-9_])|\b(?:error|fatal|panic|exception|unhandled|traceback|eaddrinuse|enoent|eacces|eperm|econnrefused|segfault|syntaxerror|typeerror|referenceerror|rangeerror|cannot find module|failed to compile|build failed|uncaught)\b|报错|异常退出|崩溃|端口已被占用|启动失败|监听失败|未捕获异常)/i;
const BENIGN_ZERO_ERROR_RE = /\b(?:0\s+errors?|errors?\s*[:=]\s*0|no\s+errors?|without\s+errors?)\b/i;

/**
 * 归一化正整数预算参数（过滤 NaN/0/负数及 (0, 1) 小数，防止 Math.floor 归零触发 slice(-0) 反转）
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function normalizePositiveInt(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && Math.floor(n) >= 1) {
    return Math.floor(n);
  }
  return fallback;
}

/**
 * 按 UTF-16 安全截断，避免劈裂四字节字符代理对产生孤立高代理（0xD800-0xDBFF）
 * @param {string} text
 * @param {number} maxUnits
 * @returns {string}
 */
function safeSliceUtf16(text, maxUnits) {
  if (maxUnits <= 0) return '';
  if (maxUnits >= text.length) return text;
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * 清洗终端与机器状态文本：移除 ANSI 转义、控制字符与 Unicode Bidi/隐藏格式字符
 * @param {unknown} input
 * @param {{ singleLine?: boolean, maxChars?: number }} [opts]
 * @returns {string}
 */
export function sanitizeTerminalText(input, opts = {}) {
  const singleLine = opts.singleLine !== false;
  const maxChars = normalizePositiveInt(opts.maxChars, 0);

  let text = String(input ?? '');
  if (!text) return '';

  text = text
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(UNICODE_FORMAT_RE, '');

  if (singleLine) {
    text = text
      .replace(/\r\n|\r|\n|\t/g, ' ')
      .replace(SINGLELINE_CTRL_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
  } else {
    text = text
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(MULTILINE_CTRL_RE, '');
  }

  if (maxChars > 0 && text.length > maxChars) {
    return truncateLine(text, maxChars);
  }
  return text;
}

/**
 * 单行超长文本截断并保留省略字符计数
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function truncateLine(text, maxChars) {
  const s = String(text ?? '');
  const limit = normalizePositiveInt(maxChars, 0);
  if (!limit || s.length <= limit) return s;
  const omitted = s.length - limit;
  const suffix = `...(+${omitted} chars)`;
  if (limit <= suffix.length + 4) {
    return safeSliceUtf16(s, limit);
  }
  return `${safeSliceUtf16(s, limit - suffix.length)}${suffix}`;
}

/**
 * 按 4 UTF-8 字节 ≈ 1 token 做轻量稳定估算（零 tokenizer 依赖）
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  return Math.ceil(Buffer.byteLength(s, 'utf8') / 4);
}

/**
 * 判断一条开发服务器日志是否属于应免截断置顶的关键告警/报错行
 * @param {{ stream?: string, text?: string }} line
 * @returns {{ isAlert: boolean, priority: number }} priority: 2=命中显式报错关键字, 1=stderr 普通输出, 0=常规日志
 */
export function classifyDevServerLogAlert(line) {
  const stream = String(line?.stream || 'stdout').toLowerCase();
  const cleanText = sanitizeTerminalText(line?.text ?? '', { singleLine: true });
  const hasExplicitError = Boolean(
    cleanText &&
    ALERT_LOG_RE.test(cleanText) &&
    !BENIGN_ZERO_ERROR_RE.test(cleanText)
  );
  if (hasExplicitError) {
    return { isAlert: true, priority: 2 };
  }
  if (stream === 'stderr' && cleanText) {
    return { isAlert: true, priority: 1 };
  }
  return { isAlert: false, priority: 0 };
}

/**
 * 格式化统一的确定性单行机器状态尾行（所有字段单行防注入清洗）
 * 例如：tg-done cli=blueprint cmd=init ok=true exit=4 outcome=needs_decision status=needs_confirmation
 * @param {string} cliName
 * @param {Record<string, unknown>} fields
 * @returns {string}
 */
export function formatDoneLine(cliName, fields = {}) {
  const safeCli = sanitizeTerminalText(cliName || 'tiangong', { singleLine: true }).replace(/[^a-zA-Z0-9._-]/g, '') || 'tiangong';
  const parts = ['tg-done', `cli=${safeCli}`];

  for (const [rawKey, rawVal] of Object.entries(fields || {})) {
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    const key = String(rawKey).replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!key) continue;

    let valStr;
    if (typeof rawVal === 'boolean' || typeof rawVal === 'number') {
      valStr = String(rawVal);
    } else {
      const cleaned = sanitizeTerminalText(rawVal, { singleLine: true, maxChars: 120 });
      if (!cleaned) continue;
      // 含空格、引号或等号时用 JSON 字符串转义，保证空格分词可无歧义解析
      valStr = /[\s"'=]/.test(cleaned) ? JSON.stringify(cleaned) : cleaned;
    }
    parts.push(`${key}=${valStr}`);
  }

  return parts.join(' ');
}

/**
 * 将退出码映射为默认语义 outcome 字符串
 * @param {number} exitCode
 * @returns {string}
 */
export function exitCodeToOutcome(exitCode) {
  if (exitCode === CLI_EXIT_CODES.OK) return CLI_OUTCOMES.OK;
  if (exitCode === CLI_EXIT_CODES.OK_WITH_WARNINGS) return CLI_OUTCOMES.WARNINGS;
  if (exitCode === CLI_EXIT_CODES.NEEDS_DECISION) return CLI_OUTCOMES.NEEDS_DECISION;
  if (exitCode === CLI_EXIT_CODES.USAGE) return CLI_OUTCOMES.USAGE;
  return CLI_OUTCOMES.ERROR;
}

/**
 * 判断输出流是否已重定向到普通文件（重定向到文件时应原样输出全文，不触发防截断落盘）
 * @param {NodeJS.WriteStream | { fd?: number }} [stream]
 * @returns {boolean}
 */
export function isStdoutFileRedirect(stream = process.stdout) {
  try {
    const fd = typeof stream?.fd === 'number' ? stream.fd : null;
    if (fd === null || fd < 0) return false;
    return fstatSync(fd).isFile();
  } catch {
    return false;
  }
}

/**
 * CLI 超长输出防截断落盘原语：
 * - 当输出 <= maxInlineBytes、显式 --no-spill 或 stdout 已重定向至文件时，直接内联写出
 * - 否则原子写入受控临时文件（UTF-8 无 BOM），stdout 仅打印 3 行路径读取指引（及可选 tg-done 尾行）
 * - 落盘失败时 Fail-Open 回退直接输出原文，绝不阻断调用方
 * @param {string} content
 * @param {{
 *   cliName?: string,
 *   ext?: string,
 *   maxInlineBytes?: number,
 *   noSpill?: boolean,
 *   spillDir?: string,
 *   doneFields?: Record<string, unknown> | null,
 *   stream?: { write: (s: string) => unknown, fd?: number },
 *   forceSpillCheck?: boolean
 * }} [opts]
 * @returns {{ spilled: boolean, bytes: number, filePath: string }}
 */
export function emitCliOutputOrSpill(content, opts = {}) {
  const text = String(content ?? '');
  const stream = opts.stream || process.stdout;
  const bytes = Buffer.byteLength(text, 'utf8');
  const maxInlineBytes = normalizePositiveInt(opts.maxInlineBytes, DEFAULT_CLI_SPILL_BYTES);
  const noSpill = Boolean(opts.noSpill);
  const redirectedToFile = !opts.forceSpillCheck && isStdoutFileRedirect(stream);

  if (noSpill || bytes <= maxInlineBytes || redirectedToFile) {
    stream.write(text);
    return { spilled: false, bytes, filePath: '' };
  }

  const safeCli = sanitizeTerminalText(opts.cliName || 'tiangong', { singleLine: true })
    .replace(/[^a-zA-Z0-9._-]/g, '') || 'tiangong';
  const safeExt = String(opts.ext || 'txt').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'txt';
  const dir = opts.spillDir || join(tmpdir(), 'tiangong-cli-spill');
  const fileName = `${safeCli}-${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}.${safeExt}`;
  const filePath = join(dir, fileName);

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      stream.write(text);
      return { spilled: false, bytes, filePath: '' };
    }
    writeFileSync(filePath, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const lines = [
      `[tiangong ${safeCli}] 输出共 ${bytes} 字节，已超过终端安全阈值（${maxInlineBytes}B），完整内容已写入：`,
      filePath,
      '请使用文件读取工具按行段读取，避免终端输出被宿主静默截断。'
    ];
    if (opts.doneFields && typeof opts.doneFields === 'object') {
      lines.push(formatDoneLine(safeCli, {
        ...opts.doneFields,
        spilled: true,
        spillBytes: bytes
      }));
    }
    stream.write(lines.join('\n') + '\n');
    return { spilled: true, bytes, filePath };
  } catch {
    stream.write(text);
    return { spilled: false, bytes, filePath: '' };
  }
}
