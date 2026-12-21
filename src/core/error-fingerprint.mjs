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

// 控制字符（保留空格、制表符、换行与回车，供多行聚焦提取与空白合并）
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

// 命令结果外层包装前缀（Antigravity GENERIC 输出常见头）
const CMD_OUTPUT_WRAPPER_PREFIX_RE = /^command exited with code \d+\.?(?:\s*command output:)?\s*/i;
const CMD_OUTPUT_WRAPPER_ONLY_RE = /^command exited with code \d+\.?(?:\s*command output:)?$/i;

// 测试与构建前导噪声行（仅在存在明确报错行时剥离，避免抢占前 400 字窗口）
const NOISE_LINE_RE =
  /^(?:npm\s+(?:notice|warn)\b|>\s+\S+@\S+|>\s+(?:node|npm|pnpm|yarn|bun|tsc|esbuild|vite)\b|[\u2714\u2713]\s|ok\s+\d+\b|pass(?:ed)?\b|\u2139\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|\u25b6\s)/i;

// node --test 失败摘要分段标记
const FAILING_TESTS_HEADER_RE = /^\u2139\s*failing tests:?$|^failing tests:?$/i;

// 强失败特征行（用于从长多行构建/测试日志中精准定位真实根因）
const STRONG_ERROR_LINE_RE =
  /^\s*(?:[\u2716\u00d7]\s|not ok\s+\d+\b|fail(?:ed)?\b|err!|error\b|fatal\b|unhandled\b|parsererror\b|assertionerror\b|typeerror\b|referenceerror\b|syntaxerror\b|rangeerror\b|urierror\b|evalerror\b|aggregateerror\b|sqliteerror\b)|(?:\b(?:assertionerror|typeerror|referenceerror|syntaxerror|rangeerror|sqliteerror|parsererror|commandnotfoundexception|invalidoperationexception|nullreferenceexception|err_[a-z0-9_]+|enoent|eacces|eperm|eaddrinuse|ts\d{4,5}|cs\d{4,5})\b\s*:|\berror:\s+\S)/i;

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

// 显式行号与紧跟路径/代码文件扩展名后的行列号
const LINE_NUMBER_RE = /\bline \d+\b/g;
const PATH_LINE_COL_RE = /(<path>):\d+:\d+\b/g;
const FILE_EXT_LINE_COL_RE = /(\.[a-z][a-z0-9]{0,5}):\d+:\d+\b/g;

// 测试与构建耗时归一化（避免随机毫秒数打散同类报错指纹）
const DURATION_MS_RE = /\b\d+(?:\.\d+)?\s*ms\b/g;
const PAREN_SECONDS_RE = /\(\s*\d+(?:\.\d+)?\s*s\s*\)/g;
const DURATION_FIELD_RE = /\bduration_ms\s+\d+(?:\.\d+)?\b/g;

const MAX_FOCUS_LINES = 8;

/**
 * 去除 ANSI 转义与控制字符（保留换行结构）
 */
function stripAnsiAndControl(source) {
  return source
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_DCS_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(CONTROL_CHAR_RE, '');
}

/**
 * 从长多行命令/测试输出中聚焦提取核心报错片段：
 * - 单行或短文本原样返回（不改变既有一致性）
 * - 多行构建/测试日志剥离 npm notice / 通过用例等前导噪声，优先定位失败摘要或强错误锚点行
 */
export function extractErrorFocusText(rawText) {
  try {
    const source = coerceToText(rawText);
    if (!source) return '';

    const cleaned = stripAnsiAndControl(source).trim();
    if (!cleaned) return '';

    const rawLines = cleaned.split(/\r?\n/);
    if (rawLines.length <= 1) {
      if (cleaned.length > MAX_NORMALIZED_ERROR_CHARS) {
        const stripped = cleaned.replace(CMD_OUTPUT_WRAPPER_PREFIX_RE, '').trim();
        return stripped || cleaned;
      }
      return cleaned;
    }

    const lines = [];
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (CMD_OUTPUT_WRAPPER_ONLY_RE.test(trimmed)) continue;
      const unwrapped = trimmed.replace(CMD_OUTPUT_WRAPPER_PREFIX_RE, '').trim();
      if (unwrapped) lines.push(unwrapped);
    }
    if (lines.length === 0) return cleaned;

    // 1) 优先捕获 node --test 的 "failing tests:" 汇总段，避免被前序大量通过用例淹没
    const failingHeaderIdx = lines.findIndex((line) => FAILING_TESTS_HEADER_RE.test(line));
    if (failingHeaderIdx >= 0 && failingHeaderIdx + 1 < lines.length) {
      const picked = [];
      for (let i = failingHeaderIdx + 1; i < lines.length && picked.length < MAX_FOCUS_LINES; i += 1) {
        const ln = lines[i];
        if (NOISE_LINE_RE.test(ln) && !STRONG_ERROR_LINE_RE.test(ln)) continue;
        picked.push(ln);
      }
      if (picked.length > 0) {
        return picked.join('\n');
      }
    }

    // 2) 判断是否存在前导噪声或超出单段 400 字窗口，仅在需要聚焦时裁取错误锚点段
    const hasNoiseLine = lines.some((line) => NOISE_LINE_RE.test(line) && !STRONG_ERROR_LINE_RE.test(line));
    const joinedClean = lines.join(' ');
    const needsFocus = hasNoiseLine || joinedClean.length > MAX_NORMALIZED_ERROR_CHARS;
    if (!needsFocus) {
      return lines.join('\n');
    }

    const strongIdx = lines.findIndex((line) => STRONG_ERROR_LINE_RE.test(line));
    if (strongIdx >= 0) {
      const picked = [];
      for (let i = strongIdx; i < lines.length && picked.length < MAX_FOCUS_LINES; i += 1) {
        const ln = lines[i];
        if (NOISE_LINE_RE.test(ln) && !STRONG_ERROR_LINE_RE.test(ln)) continue;
        picked.push(ln);
      }
      if (picked.length > 0) {
        return picked.join('\n');
      }
    }

    const signalIdx = lines.findIndex(
      (line) => ERROR_SIGNAL_RE.test(line) && !NOISE_LINE_RE.test(line)
    );
    if (signalIdx >= 0) {
      const picked = [];
      for (let i = signalIdx; i < lines.length && picked.length < MAX_FOCUS_LINES; i += 1) {
        const ln = lines[i];
        if (NOISE_LINE_RE.test(ln) && !ERROR_SIGNAL_RE.test(ln)) continue;
        picked.push(ln);
      }
      if (picked.length > 0) {
        return picked.join('\n');
      }
    }

    const nonNoise = lines.filter((line) => !NOISE_LINE_RE.test(line));
    if (nonNoise.length > 0) {
      return nonNoise.slice(-MAX_FOCUS_LINES).join('\n');
    }
    return lines.slice(-MAX_FOCUS_LINES).join('\n');
  } catch {
    return '';
  }
}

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
 * 1. 对多行长日志聚焦提取真实报错段（剥离 npm notice / 通过用例等前导噪声）；
 * 2. 去除 ANSI 转义与控制字符、统一小写、合并连续空白；
 * 3. 替换 Windows/POSIX 绝对路径、0x 十六进制、UUID；
 * 4. 替换 ISO-8601 时间戳、10/13 位 epoch、>=8 位十六进制串、行列号与测试耗时；
 * 5. 再次合并空白并截断至前 400 字符。
 */
export function normalizeErrorText(rawText) {
  try {
    const focused = extractErrorFocusText(rawText);
    if (!focused) return '';

    let text = stripAnsiAndControl(focused)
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

    // 行列号与随机耗时归一化
    text = text.replace(LINE_NUMBER_RE, 'line <n>');
    text = text.replace(PATH_LINE_COL_RE, '$1:<n>:<n>');
    text = text.replace(FILE_EXT_LINE_COL_RE, '$1:<n>:<n>');
    text = text.replace(DURATION_FIELD_RE, 'duration_ms <dur>');
    text = text.replace(DURATION_MS_RE, '<dur>');
    text = text.replace(PAREN_SECONDS_RE, '(<dur>)');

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

// =============================================================================
// 报错类别粗聚类：把同一根因、但因代码行/路径不同而拆散的指纹归并为同一主题
// =============================================================================

/**
 * 不代表真实命令失败的采集噪声类别（扫描时不作为提炼主题呈现）
 */
export const NOISE_ERROR_CATEGORIES = Object.freeze([
  'noise_background',
  'noise_misattributed_output',
  'noise_hook_denied'
]);

/**
 * 由外层 Shell 引起、与被调用程序无关的类别（聚类时不区分程序名）
 */
export const SHELL_LEVEL_ERROR_CATEGORIES = Object.freeze(['pwsh_parser_error']);

const NOISE_CATEGORY_SET = new Set(NOISE_ERROR_CATEGORIES);

// 仅匹配输出开头的噪声特征（剥离外层命令包装后判断）
const HEAD_NOISE_RULES = [
  ['noise_background', /^(?:tool is running as a background task|command running in background|started background command|background command id)/i],
  ['noise_misattributed_output', /^(?:showing lines \d+(?:\s*-\s*\d+)? of \d+|partial read \(lines \d+|\d{1,6}:\s)/i]
];

// 按优先级排列：先识别 Shell 层与模块解析问题，再识别通用失败形态
const ERROR_CATEGORY_RULES = [
  ['noise_hook_denied', /tool call denied by pre-tool hook/i],
  ['pwsh_parser_error', /\bparsererror\b|in expression or statement|missing type name after '\['|the string is missing the terminator|missing closing '[)}\]]'/i],
  ['module_not_found', /err_module_not_found|cannot find module|cannot find package|modulenotfounderror|no module named/i],
  ['test_failure', /(?:^|\s)[\u2716\u00d7]\s|failing tests|not ok \d+|assertionerror/i],
  ['inline_script_syntax', /\[eval\d*\]|file "<string>", line|syntaxerror\b/i],
  ['regex_parse_error', /regex parse error|invalid regular expression|unterminated character class|unclosed group/i],
  ['unknown_cli_option', /unknown (?:option|command|argument|flag|subcommand)|unknown --cli command|unrecognized (?:option|argument|arguments|command)|invalid option|unexpected argument|未知参数|未知子命令/i],
  ['path_not_found', /\benoent\b|no such file or directory|系统找不到指定的(?:路径|文件)|os error [23]\b|cannot find path|file does not exist|could not find (?:a part of )?the path/i],
  ['permission_denied', /\beacces\b|\beperm\b|access is denied|拒绝访问|permission denied/i],
  ['build_error', /\berror ts\d{4,5}\b|\berror cs\d{4,5}\b|build failed/i],
  ['runtime_error', /\btypeerror\b|\breferenceerror\b|\brangeerror\b|nullreferenceexception|invalidoperationexception/i],
  ['network_error', /econnrefused|enotfound|etimedout|econnreset|could not resolve host|network error|socket hang up/i],
  ['timeout', /timed out|timeout of \d+ms|超时/i],
  ['git_error', /(?:^|\s)fatal:|error: pathspec|not a git repository|merge conflict/i]
];

/**
 * 将命令失败文本粗分为稳定的报错类别（未命中任何规则返回 'other'）
 */
export function classifyErrorCategory(rawText) {
  try {
    const source = stripAnsiAndControl(coerceToText(rawText)).trim();
    if (!source) return 'other';
    const head = source.replace(CMD_OUTPUT_WRAPPER_PREFIX_RE, '').trim();
    for (const [category, re] of HEAD_NOISE_RULES) {
      if (re.test(head)) return category;
    }
    for (const [category, re] of ERROR_CATEGORY_RULES) {
      if (re.test(source)) return category;
    }
    return 'other';
  } catch {
    return 'other';
  }
}

/**
 * 判断报错类别是否属于采集噪声
 */
export function isNoiseErrorCategory(category) {
  return NOISE_CATEGORY_SET.has(String(category || ''));
}

// 天工 blueprint-cli check-acceptance 常规预检缺证过滤：只忽略单条命令的必读/缺终审预检（exit=1），保留用法错/归属错/串联命令失败/异常崩溃
const BLUEPRINT_CHECK_ACCEPTANCE_CMD_RE = /\bblueprint-cli(?:\.mjs)?\b[^\r\n;&|]*\bcheck-acceptance\b/i;
const SHELL_CHAIN_OPERATOR_RE = /&&|\|\||[;|\r\n]/;
const CHECK_ACCEPTANCE_REAL_ERROR_RE = new RegExp(
  [
    'Checks:\\s*\\d+\\/\\d+\\s+passed',
    '##\\s*\\[FAIL\\b',
    '\\b(?:INVALID_USAGE|RUNTIME_ERROR|BLUEPRINT_OWNER_MISMATCH|MISSING_CONVERSATION|BLUEPRINT_NOT_FOUND)\\b',
    '宿主会话、项目或工作区不一致',
    '请指定已批准工程中待复核的|请核实已批准的工程',
    '未知参数|未知短参数|参数提示|缺少值',
    '\\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|AssertionError|ERR_MODULE_NOT_FOUND|ENOENT|EACCES|EPERM|EADDRINUSE|SQLITE_ERROR|ParserError|UnhandledPromiseRejection)\\b',
    '\\berror\\s+(?:TS|CS)\\d{4,5}\\b|Build FAILED|\\bnot ok\\s+\\d+\\b',
    '\\bat\\s+(?:file:\\/\\/\\/|Object\\.|ModuleJob\\.|node:)'
  ].join('|'),
  'i'
);
const CHECK_ACCEPTANCE_STRICT_PREFLIGHT_RE = new RegExp(
  [
    '"command"\\s*:\\s*"check-acceptance"[\\s\\S]*"code"\\s*:\\s*"EVIDENCE_INCOMPLETE"',
    'tg-done\\s+cli=blueprint\\s+cmd=check-acceptance\\b[^\\r\\n]*\\bcode=EVIDENCE_INCOMPLETE\\b',
    '(?:"preflight"\\s*:\\s*true[\\s\\S]*"ok"\\s*:\\s*false|"ok"\\s*:\\s*false[\\s\\S]*"preflight"\\s*:\\s*true)',
    '(?:^|\\s)(?:必读：|读删除补丁：|当前快照：[0-9a-f]{8,})',
    '-\\s+[A-Za-z0-9_.-]+\\s+(?:完整初审及全新独立终审|完整独立审查|增量独立复核|重新交回并完整审查)',
    '独立审查覆盖或实际模型档位不足|缺少(?:独立终审|独立审查|主规划机检)|尚未验收|仍有待验证项未通过|未完成阶段验证'
  ].join('|'),
  'i'
);

/**
 * 判定命令行及其输出是否属于天工 blueprint-cli check-acceptance 的常规预检返回（缺少独立审查/终审/机检清单）。
 * - 严格要求单条命令（不含 && / || / ; / | / 换行），避免误吞同条串联命令中构建、测试或脚本的真实失败；
 * - 仅过滤常规预检非零退出（exitCode === 1 或未知），严禁吞掉参数用法错（exit=2）、归属不一致、fast_run_checks 汇总报错或运行时崩溃。
 */
export function isBlueprintCheckAcceptancePreflight(command, outputText, { exitCode = null } = {}) {
  try {
    const cmd = stripAnsiAndControl(coerceToText(command)).trim();
    if (!cmd || SHELL_CHAIN_OPERATOR_RE.test(cmd) || !BLUEPRINT_CHECK_ACCEPTANCE_CMD_RE.test(cmd)) return false;

    if (exitCode !== null && exitCode !== undefined && exitCode !== '') {
      const codeNum = Number(exitCode);
      if (Number.isFinite(codeNum) && codeNum !== 1) return false;
    }

    const text = stripAnsiAndControl(coerceToText(outputText)).trim();
    if (!text) return false;
    if (CHECK_ACCEPTANCE_REAL_ERROR_RE.test(text)) return false;

    return CHECK_ACCEPTANCE_STRICT_PREFLIGHT_RE.test(text);
  } catch {
    return false;
  }
}
