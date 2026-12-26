/**
 * 天工（TianGong）事中安全围栏与 PowerShell 归一化解码引擎（PreToolUse -> run_command）
 *
 * 职责与边界：
 * 1. 纯内存命令归一化与解码（normalizeCommand）：剥离 --% 停止解析符、powershell/pwsh/cmd/bash 外壳、
 *    UTF-16LE -EncodedCommand 解码（含非法/空白/乱码/超 64KB 拦截）、iex 字面量提取与别名映射。
 * 2. 四大确定性高危规则拦截（evaluateSafetyFence）：
 *    - FS 越界强删（safety_fence_fs，默认 deny）
 *    - SEC 明文读凭据（safety_fence_secret，默认 deny）
 *    - SQL 破坏（safety_fence_sql，默认 deny）
 *    - GIT 危险操作（safety_fence_git，默认 force_ask，同轮超限降级 deny）
 * 3. 支持 #allow-danger 单次逃生口（仅当前消息生效）、events.jsonl 审计记录与全链路 Fail-Open。
 */

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path';
import { appendEvent } from '../../core/events.mjs';
import { unwrapJsonString } from '../../core/insights-contract.mjs';
import { matchGlob, matchSegmentWildcard, normalizeSlashes } from '../../core/path-glob.mjs';
import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { loadProjectHygieneConfig } from '../../core/repo-hygiene-audit.mjs';
import { updateStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './escape-hatch.mjs';

const MAX_RECURSION_DEPTH = 6;
const MAX_ENCODED_DECODED_BYTES = 65536;
const MAX_TARGET_SUMMARY_CHARS = 80;

const ALIAS_MAP = Object.freeze({
  ri: 'remove-item',
  rd: 'remove-item',
  del: 'remove-item',
  erase: 'remove-item',
  gc: 'get-content',
  cat: 'get-content',
  type: 'get-content'
});

const PS_BOOL_FLAGS = new Set([
  '-noprofile', '-nop', '-noninteractive', '-noni', '-nologo', '-nol',
  '-noexit', '-noe', '-sta', '-mta', '-login', '-l'
]);

const PS_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-ex', '-exec', '-windowstyle', '-w', '-win', '-window',
  '-workingdirectory', '-wd', '-outputformat', '-of', '-o', '-inputformat', '-if',
  '-configurationname', '-custompipename', '-version', '-v', '-settingsfile'
]);

const PS_ENCODED_CMD_RE = /^-(?:e|ec|en[a-z]*)$/i;
const PS_ENCODED_CMD_PREFIX = '-encodedcommand';
const PS_CMD_FLAG_RE = /^-(?:c|co[a-z]*)$/i;
const PS_CMD_PREFIX = '-command';
const PS_FILE_FLAG_RE = /^-(?:f|fi[a-z]*)$/i;
const PS_FILE_PREFIX = '-file';

const PS_RECURSE_FLAG_RE = /^-r(?:e(?:c(?:u(?:r(?:se?)?)?)?)?)?$/i;
const PS_FORCE_FLAG_RE = /^-fo(?:r(?:ce?)?)?$/i;
const PS_PATH_FLAG_RE = /^-p(?:a(?:th?)?)?$/i;
const PS_LITERAL_PATH_FLAG_RE = /^(?:-l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:th?)?)?)?)?)?)?)?)?)?|-lp)$/i;
const PS_RM_VALUE_FLAG_RE = /^-(?:fi(?:l(?:t(?:er?)?)?)?|in(?:c(?:l(?:u(?:de?)?)?)?)?|ex(?:c(?:l(?:u(?:de?)?)?)?)?|st(?:r(?:e(?:am?)?)?)?|cr(?:e(?:d(?:e(?:n(?:t(?:i(?:al?)?)?)?)?)?)?)?|ea|wa|ia|ov|ev|erroraction|warningaction|informationaction|outvariable|errorvariable)$/i;

const PS_GC_VALUE_FLAG_RE = /^-(?:to(?:t(?:a(?:l(?:c(?:o(?:u(?:nt?)?)?)?)?)?)?)?|ta(?:il?)?|he(?:ad?)?|fi(?:r(?:st?)?)?|la(?:st?)?|en(?:c(?:o(?:d(?:i(?:ng?)?)?)?)?)?|de(?:l(?:i(?:m(?:i(?:ter?)?)?)?)?)?|re(?:a(?:d(?:c(?:o(?:u(?:nt?)?)?)?)?)?)?|st(?:r(?:e(?:am?)?)?)?|ea|wa|ia|erroraction|warningaction)$/i;
const PS_GC_FULL_VALUE_FLAG_RE = /^-(?:totalcount|tail|head|first|last|encoding|delimiter|readcount|stream|erroraction|warningaction)$/i;

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'
]);
const GIT_PUSH_VALUE_FLAGS = new Set([
  '-o', '--push-option', '--repo', '--receive-pack', '--exec'
]);
const GIT_CLEAN_VALUE_FLAGS = new Set(['-e', '--exclude']);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  '-m', '-M', '-c', '-C', '--sort', '--format', '--contains', '--no-contains',
  '--merged', '--no-merged', '--points-at', '--track', '--set-upstream-to', '-u'
]);

const SEC_EXEMPT_SUFFIX_RE = /\.(?:example|sample|template|dist)$/i;
const SEC_READ_PROGRAMS = new Set(['get-content', 'head', 'tail', 'less', 'more']);

const SQL_CLIENT_PROGRAMS = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'bcp', 'duckdb',
  'clickhouse-client', 'cockroach', 'snowsql', 'bq', 'usql', 'pgcli',
  'mycli', 'litecli', 'isql', 'osql'
]);
const SQL_NON_EXEC_PROGRAMS = new Set([
  'git', 'rg', 'ripgrep', 'grep', 'findstr', 'select-string', 'ag', 'ack'
]);
const SQL_PRINT_ONLY_PROGRAMS = new Set(['echo', 'write-host', 'write-output', 'printf']);

const SQL_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const SQL_MAINTENANCE_DBS = new Set(['postgres', 'template1', 'master', 'msdb', 'mysql', 'sys', 'defaultdb']);
const SQL_EXACT_LOCAL_FILE_RE = /^(?:--?(?:file|db|database)=)?([^\s'"`;|&()<>]+\.(?:db|sqlite|sqlite3))$/i;
const SQL_SAFE_ENV_NAME_RE = /(test|dev|local|scratch|fixture)/i;
const DOCKER_GLOBAL_VALUE_FLAGS = new Set([
  '-H', '--host', '--url', '--context', '-c', '--connection', '--identity', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey'
]);
const DOCKER_REMOTE_ENV_RE = /(?:^|[\s;|&])(?:\$env:)?(?:DOCKER_HOST|DOCKER_CONTEXT|DOCKER_TLS_VERIFY|DOCKER_CERT_PATH|PODMAN_HOST|PODMAN_CONNECTION|CONTAINER_HOST)\s*=/i;
const DOCKER_EXEC_VALUE_FLAGS = new Set([
  '-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys'
]);
const DOCKER_LOCAL_CONTEXTS = new Set(['default', 'desktop-linux', 'rancher-desktop', 'colima', 'orbstack', 'podman']);

const SAFETY_FENCE_KNOWN_PROGRAMS = new Set([
  ...Object.keys(ALIAS_MAP),
  'remove-item', 'get-content', 'rm', 'rmdir', 'find', 'truncate',
  'head', 'tail', 'less', 'more', 'git',
  'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'iex', 'invoke-expression',
  ...SQL_CLIENT_PROGRAMS
]);

const WIN_DRIVE_PATH_PREFIX_RE = /(?:^|[\s=])(?:[A-Za-z]:\\|\\\\)/;

/**
 * 统一从工具参数中提取命令行字符串
 */
function extractCommandText(args) {
  if (!args || typeof args !== 'object') return '';
  const raw = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd ?? '';
  const unwrapped = unwrapJsonString(raw);
  if (typeof unwrapped === 'string') return unwrapped;
  return typeof raw === 'string' ? raw : '';
}

/**
 * 判断双引号内出现的 `\` 紧接 `"` 时是否为 Windows 路径尾斜杠（而非转义引号）
 */
function isWindowsTrailingSlashBeforeQuote(src, slashIdx, quoteContent) {
  if (WIN_DRIVE_PATH_PREFIX_RE.test(quoteContent)) {
    return true;
  }
  // 向后扫描若无其他可配对的 `"`，把 `\"` 当作闭合引号（兜底相对路径如 `"dir\"`）
  for (let k = slashIdx + 2; k < src.length; k += 1) {
    if (src[k] === '"') return false;
  }
  return true;
}

/**
 * 从引号起始位置扫描整段单/双引号字面量，统一处理 PowerShell `''` / `` `" `` 与 Windows `"D:\"` 尾斜杠
 * @returns {{ rawSlice: string, unquoted: string, endIdx: number, closed: boolean }}
 */
function readQuotedSpan(src, startIdx) {
  const quote = src[startIdx];
  let unquoted = '';
  let rawBody = '';

  if (quote === "'") {
    for (let i = startIdx + 1; i < src.length; i += 1) {
      const ch = src[i];
      if (ch === "'" && src[i + 1] === "'") {
        unquoted += "'";
        rawBody += "''";
        i += 1;
        continue;
      }
      if (ch === "'") {
        return {
          rawSlice: src.slice(startIdx, i + 1),
          unquoted,
          endIdx: i,
          closed: true
        };
      }
      unquoted += ch;
      rawBody += ch;
    }
    return { rawSlice: src.slice(startIdx), unquoted, endIdx: src.length - 1, closed: false };
  }

  for (let i = startIdx + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '`' && i + 1 < src.length) {
      const next = src[i + 1];
      rawBody += ch + next;
      unquoted += (next === '"' || next === '`' || next === '$') ? next : ch + next;
      i += 1;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '"' && !isWindowsTrailingSlashBeforeQuote(src, i, rawBody)) {
      rawBody += '\\"';
      unquoted += '"';
      i += 1;
      continue;
    }
    if (ch === '"') {
      return {
        rawSlice: src.slice(startIdx, i + 1),
        unquoted,
        endIdx: i,
        closed: true
      };
    }
    rawBody += ch;
    unquoted += ch;
  }
  return { rawSlice: src.slice(startIdx), unquoted, endIdx: src.length - 1, closed: false };
}

/**
 * 剥离引号外的独立 PowerShell 停止解析符 `--%`
 */
function stripStopParsingToken(rawCmd) {
  const src = String(rawCmd || '').trim();
  if (!src || !src.includes('--%')) return src;

  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      out += span.rawSlice;
      i = span.endIdx;
      continue;
    }
    if (
      ch === '-' &&
      src.slice(i, i + 3) === '--%' &&
      (i === 0 || /[\s;|&(]/.test(src[i - 1])) &&
      (i + 3 === src.length || /[\s;|&)]/.test(src[i + 3]))
    ) {
      out += ' ';
      i += 2;
      continue;
    }
    out += ch;
  }
  return out.trim();
}

/**
 * 按引号外命令分隔符（; / && / || / 换行）拆分复合命令行（尊重单/双引号与括号/花括号）
 */
function splitSegmentsRespectQuotes(commandText) {
  const src = String(commandText || '');
  const segments = [];
  let cur = '';
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      cur += span.rawSlice;
      i = span.endIdx;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;

    if ((ch === '\n' || ch === '\r') && parenDepth === 0 && braceDepth === 0) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' && parenDepth === 0 && braceDepth === 0) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) && parenDepth === 0 && braceDepth === 0) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * 按引号外且括号/花括号外的单管道符 `|` 拆分流水线阶段
 */
function splitPipelineRespectQuotes(segment) {
  const src = String(segment || '');
  const stages = [];
  let cur = '';
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      cur += span.rawSlice;
      i = span.endIdx;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;

    if (ch === '|' && src[i + 1] !== '|' && src[i - 1] !== '|' && parenDepth === 0 && braceDepth === 0) {
      if (cur.trim()) stages.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

function stripOutQuotePsBackticks(token) {
  const src = String(token || '');
  if (!src.includes('`')) return src;
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '`' && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      out += src[i + 1];
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 词法参数拆分（兼容 PowerShell 反引号、单引号转义与 Windows `"D:\"` 尾斜杠）
 */
function tokenizeArgsSafe(text) {
  const src = String(text || '');
  const tokens = [];
  let cur = '';
  let hasToken = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      cur += span.unquoted;
      hasToken = true;
      i = span.endIdx;
      continue;
    }
    if (ch === '`' && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      cur += src[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || cur) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken || cur) tokens.push(cur);
  return tokens;
}

/**
 * 剥离命令前导调用符与包装器（&、dot-source、环境变量赋值、env/sudo/nohup 等）
 */
function stripCommandPrefixes(stageText) {
  let rest = String(stageText || '').trim();
  for (let i = 0; i < 8; i += 1) {
    if (rest.startsWith('&') && !rest.startsWith('&&')) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    if (rest.startsWith('. ') || rest.startsWith('.\t')) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    const envAssign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/.exec(rest);
    if (envAssign) {
      rest = rest.slice(envAssign[0].length).trimStart();
      continue;
    }
    const wrapper = /^(?:env|sudo|doas|command|nice|nohup|time|exec|timeout\s+\S+)\s+/i.exec(rest);
    if (wrapper) {
      rest = rest.slice(wrapper[0].length).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

/**
 * 解析阶段首命令与参数尾部
 */
function parseStageHead(stageText) {
  const cleaned = stripCommandPrefixes(stageText);
  if (!cleaned) return { program: '', rawToken: '', rest: '', cleaned: '' };
  const match = /^("([^"]*)"|'([^']*)'|([^\s]+))(?:\s+([\s\S]*))?$/.exec(cleaned);
  if (!match) return { program: '', rawToken: '', rest: '', cleaned };
  let rawToken = match[2] ?? match[3] ?? match[4] ?? '';
  if (match[4] !== undefined) {
    rawToken = stripOutQuotePsBackticks(rawToken);
  }
  const sepIdx = Math.max(rawToken.lastIndexOf('/'), rawToken.lastIndexOf('\\'));
  let base = (sepIdx >= 0 ? rawToken.slice(sepIdx + 1) : rawToken)
    .replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '')
    .toLowerCase();
  if (
    match[4] !== undefined &&
    !rawToken.includes(':') &&
    !rawToken.includes('/') &&
    rawToken.includes('\\') &&
    !rawToken.startsWith('.\\') &&
    !rawToken.startsWith('..\\')
  ) {
    const unescaped = rawToken.replace(/\\/g, '');
    if (/^[a-z0-9._-]+$/i.test(unescaped)) {
      const unescapedBase = unescaped.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();
      if (SAFETY_FENCE_KNOWN_PROGRAMS.has(unescapedBase) || !SAFETY_FENCE_KNOWN_PROGRAMS.has(base)) {
        base = unescapedBase;
      }
    }
  }
  return {
    program: base,
    rawToken,
    rest: String(match[5] || '').trim(),
    cleaned
  };
}

/**
 * 若文本为单独的引号字面量或外层带括号的引号字面量，剥离外层并返回内部字符串；否则返回 null
 */
function extractQuotedLiteral(rawText) {
  let s = String(rawText || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) break;
    s = inner;
  }
  if (s.length < 2 || (s[0] !== "'" && s[0] !== '"')) return null;
  const span = readQuotedSpan(s, 0);
  return (span.closed && span.endIdx === s.length - 1) ? span.unquoted : null;
}

/**
 * 校验并解码 PowerShell Base64 UTF-16LE `-EncodedCommand` 参数
 */
function decodePowershellEncodedCommand(rawArg) {
  const raw = String(rawArg ?? '');
  const compact = raw.replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return { ok: false, reason: 'Base64 编码格式非法' };
  }
  // 解码前做字节上界预判，避免超长载荷分配过大内存
  const estMaxBytes = Math.ceil((compact.length * 3) / 4);
  if (estMaxBytes > MAX_ENCODED_DECODED_BYTES + 3) {
    return { ok: false, reason: '编码命令超出 64KB 大小上限' };
  }
  let buf;
  try {
    buf = Buffer.from(compact, 'base64');
  } catch {
    return { ok: false, reason: 'Base64 解码失败' };
  }
  if (buf.length === 0 || buf.length % 2 !== 0) {
    return { ok: false, reason: 'UTF-16LE 字节长度非法' };
  }
  if (buf.length > MAX_ENCODED_DECODED_BYTES) {
    return { ok: false, reason: '解码后内容超过 64KB 上限' };
  }
  const decoded = buf.toString('utf16le');
  if (decoded.length > MAX_ENCODED_DECODED_BYTES) {
    return { ok: false, reason: '解码后字符数超过 64KB 上限' };
  }
  if (!decoded.trim()) {
    return { ok: false, reason: '解码结果为空白无效内容' };
  }
  // 检查控制字符、NUL、替换字符 U+FFFD、孤立代理项与连续 ASCII 命令特征（防 UTF-8 误作 UTF-16LE 乱码）
  if (
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/.test(decoded) ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(decoded) ||
    !/[A-Za-z0-9_.\\/-]{2,}/.test(decoded)
  ) {
    return { ok: false, reason: '解码结果包含乱码或非法的 UTF-16LE 控制字符' };
  }
  return { ok: true, decoded };
}

function normalizePsFlag(flag) {
  const lower = String(flag || '').toLowerCase();
  return lower.startsWith('/') ? `-${lower.slice(1)}` : lower;
}

function isPsEncodedFlag(flag) {
  const norm = normalizePsFlag(flag);
  if (!norm.startsWith('-') || !PS_ENCODED_CMD_RE.test(norm)) return false;
  return norm === '-ec' || PS_ENCODED_CMD_PREFIX.startsWith(norm);
}

function isPsCommandFlag(flag) {
  const norm = normalizePsFlag(flag);
  if (!norm.startsWith('-') || !PS_CMD_FLAG_RE.test(norm)) return false;
  return PS_CMD_PREFIX.startsWith(norm);
}

function isPsFileFlag(flag) {
  const norm = normalizePsFlag(flag);
  if (!norm.startsWith('-') || !PS_FILE_FLAG_RE.test(norm)) return false;
  return PS_FILE_PREFIX.startsWith(norm);
}

function isPsBoolFlag(norm) {
  if (PS_BOOL_FLAGS.has(norm)) return true;
  return (
    (norm.length >= 4 && '-noprofile'.startsWith(norm)) ||
    (norm.length >= 5 && '-noninteractive'.startsWith(norm)) ||
    (norm.length >= 4 && '-nologo'.startsWith(norm)) ||
    (norm.length >= 4 && '-noexit'.startsWith(norm))
  );
}

function isPsValueFlag(norm) {
  if (PS_VALUE_FLAGS.has(norm)) return true;
  return (
    (norm.length >= 3 && '-executionpolicy'.startsWith(norm)) ||
    (norm.length >= 2 && '-windowstyle'.startsWith(norm)) ||
    (norm.length >= 3 && '-workingdirectory'.startsWith(norm)) ||
    (norm.length >= 3 && '-outputformat'.startsWith(norm)) ||
    (norm.length >= 3 && '-inputformat'.startsWith(norm)) ||
    (norm.length >= 5 && '-configurationname'.startsWith(norm)) ||
    (norm.length >= 3 && '-custompipename'.startsWith(norm)) ||
    (norm.length >= 3 && '-settingsfile'.startsWith(norm)) ||
    (norm.length >= 2 && '-version'.startsWith(norm))
  );
}

/**
 * 解析外层 powershell / pwsh 的参数，返回 `{ kind: 'encoded'|'command'|'file'|'none', ... }`
 */
function extractPowershellInner(rest) {
  const tokens = tokenizeArgsSafe(rest);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const colonOrEq = /^([^:=]+)[:=]([\s\S]*)$/.exec(tok);
    const flagPart = colonOrEq ? colonOrEq[1] : tok;
    const inlineVal = colonOrEq ? colonOrEq[2] : null;
    const normFlag = normalizePsFlag(flagPart);

    if (isPsEncodedFlag(flagPart)) {
      const b64 = inlineVal !== null ? inlineVal : (i + 1 < tokens.length ? tokens[i + 1] : '');
      return { kind: 'encoded', payload: b64 };
    }
    if (isPsCommandFlag(flagPart)) {
      const tailTokens = inlineVal !== null
        ? (inlineVal ? [inlineVal, ...tokens.slice(i + 1)] : tokens.slice(i + 1))
        : tokens.slice(i + 1);
      const inner = tailTokens.join(' ').trim();
      if (!inner || inner === '-') return { kind: 'none' };
      return { kind: 'command', payload: inner };
    }
    if (isPsFileFlag(flagPart)) {
      return { kind: 'file' };
    }
    if (isPsBoolFlag(normFlag)) continue;
    if (isPsValueFlag(normFlag)) {
      if (inlineVal === null) i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    // 无 -Command / -File 时 PowerShell 将位置参数按空格拼接为命令执行
    const inner = tokens.slice(i).join(' ').trim();
    return inner ? { kind: 'command', payload: inner } : { kind: 'none' };
  }
  return { kind: 'none' };
}

function extractCmdOrPosixShellInner(program, rest) {
  if (program === 'cmd') {
    const src = String(rest || '');
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i += 1;
      if (i >= src.length) break;
      const ch = src[i];
      if (ch === '"' || ch === "'") {
        const span = readQuotedSpan(src, i);
        i = span.endIdx + 1;
        continue;
      }
      const slice = src.slice(i);
      const preFlag = /^\/(?:[dauqs]|t:[^\s/"']{1,2}|[efv]:(?:on|off))(?=$|\s|\/|["'])/i.exec(slice);
      if (preFlag) {
        i += preFlag[0].length;
        continue;
      }
      if (/^\/[ck]/i.test(slice)) {
        const afterFlagIdx = i + 2;
        const rawTail = src.slice(afterFlagIdx).trim();
        if (!rawTail) return '';
        if (rawTail.startsWith('"')) {
          const span = readQuotedSpan(rawTail, 0);
          if (span.closed && span.endIdx === rawTail.length - 1) {
            return span.unquoted.trim();
          }
        }
        return rawTail;
      }
      while (i < src.length && !/\s/.test(src[i]) && src[i] !== '"' && src[i] !== "'") {
        i += 1;
      }
    }
    return '';
  }
  const tokens = tokenizeArgsSafe(rest);
  if (program === 'bash' || program === 'sh' || program === 'zsh') {
    let hasCFlag = false;
    const valueFlags = new Set(['-o', '+o', '--rcfile', '--init-file']);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = String(tokens[i] ?? '');
      if (tok === '--') {
        return hasCFlag && i + 1 < tokens.length ? String(tokens[i + 1] || '').trim() : '';
      }
      if (valueFlags.has(tok)) {
        if (i + 1 < tokens.length) i += 1;
        continue;
      }
      if (!tok.startsWith('--') && /^-[a-z]*c[a-z]*$/i.test(tok)) {
        hasCFlag = true;
        continue;
      }
      if ((tok.startsWith('-') || tok.startsWith('+')) && tok !== '-' && tok !== '+') {
        continue;
      }
      return hasCFlag ? String(tokens[i] || '').trim() : '';
    }
  }
  return '';
}

function extractIexInner(rest) {
  let body = String(rest || '').trim();
  if (!body) return '';
  if (/^-(?:c|co[a-z]*)(?:[:=]\s*|\s+)/i.test(body)) {
    body = body.replace(/^-(?:c|co[a-z]*)(?:[:=]|\s+)\s*/i, '').trim();
  }
  const lit = extractQuotedLiteral(body);
  return lit !== null ? lit : '';
}

function scanDoubleQuotedEmbedded(rawInner, blocks) {
  for (let i = 0; i < rawInner.length; i += 1) {
    const ch = rawInner[i];
    if (ch === '\\' && i + 1 < rawInner.length) {
      i += 1;
      continue;
    }
    if (
      ch === '`' &&
      i + 1 < rawInner.length &&
      (rawInner[i + 1] === '`' || rawInner[i + 1] === '$' || rawInner[i + 1] === '"')
    ) {
      i += 1;
      continue;
    }
    if (ch === '$' && rawInner[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < rawInner.length && depth > 0) {
        const c = rawInner[j];
        if (c === "'") {
          j = readQuotedSpan(rawInner, j).endIdx + 1;
          continue;
        }
        if (c === '\\' && j + 1 < rawInner.length) {
          j += 2;
          continue;
        }
        if (
          c === '`' &&
          j + 1 < rawInner.length &&
          (rawInner[j + 1] === '`' || rawInner[j + 1] === '$' || rawInner[j + 1] === '"')
        ) {
          j += 2;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const inner = rawInner.slice(i + 2, j - 1).trim();
        if (inner) blocks.push(inner);
        i = j - 1;
        continue;
      }
    }
    if (ch === '`') {
      let j = i + 1;
      let foundClose = false;
      while (j < rawInner.length) {
        const c = rawInner[j];
        if (c === '\\' && j + 1 < rawInner.length) {
          j += 2;
          continue;
        }
        if (c === '`' && rawInner[j + 1] === '`') {
          j += 2;
          continue;
        }
        if (c === '`') {
          foundClose = true;
          break;
        }
        j += 1;
      }
      if (foundClose) {
        const inner = rawInner.slice(i + 1, j);
        if (/\s/.test(inner) && inner.trim()) {
          blocks.push(inner.trim());
        }
        i = j;
      }
    }
  }
}

/**
 * 提取引号外的 `{ ... }`、`$( ... )`、子壳 `(...)`、成对反引号及双引号内嵌 `$(...)`/`` `...` ``
 */
function extractEmbeddedBlocks(stageText) {
  const src = String(stageText || '');
  const blocks = [];
  const stack = [];
  let prevNonSpace = '';

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      if (ch === '"') {
        const bodyEnd = span.closed ? span.endIdx : src.length;
        scanDoubleQuotedEmbedded(src.slice(i + 1, bodyEnd), blocks);
      }
      i = span.endIdx;
      prevNonSpace = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '$' || src[i + 1] === '`')) {
      prevNonSpace = src[i + 1];
      i += 1;
      continue;
    }
    if (ch === '`' && i + 1 < src.length && (src[i + 1] === '`' || src[i + 1] === '$')) {
      prevNonSpace = src[i + 1];
      i += 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let foundClose = false;
      while (j < src.length) {
        const c = src[j];
        if (c === '\\' && j + 1 < src.length && (src[j + 1] === '$' || src[j + 1] === '`')) {
          j += 2;
          continue;
        }
        if (c === '`' && src[j + 1] === '`') {
          j += 2;
          continue;
        }
        if (c === "'" || c === '"') {
          j = readQuotedSpan(src, j).endIdx + 1;
          continue;
        }
        if (c === '`') {
          foundClose = true;
          break;
        }
        j += 1;
      }
      if (foundClose) {
        const inner = src.slice(i + 1, j);
        if (/\s/.test(inner) && inner.trim()) {
          blocks.push(inner.trim());
        }
        i = j;
        prevNonSpace = '`';
        continue;
      }
    }
    if (ch === '$' && src[i + 1] === '(') {
      stack.push({ type: 'subexpr', start: i + 2, isSubshell: false });
      prevNonSpace = '(';
      i += 1;
      continue;
    }
    if (ch === '(') {
      const isSubshell = prevNonSpace === '' || /[;&|(]/.test(prevNonSpace);
      stack.push({ type: 'paren', start: i + 1, isSubshell });
      prevNonSpace = '(';
      continue;
    }
    if (ch === '{') {
      stack.push({ type: 'brace', start: i + 1, isSubshell: false });
      prevNonSpace = '{';
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const top = stack.pop();
      if (top.type === 'subexpr' || (top.type === 'paren' && top.isSubshell)) {
        const inner = src.slice(top.start, i).trim();
        if (inner) blocks.push(inner);
      }
      prevNonSpace = ')';
      continue;
    }
    if (ch === '}' && stack.length > 0) {
      const top = stack.pop();
      if (top.type === 'brace') {
        const inner = src.slice(top.start, i).trim();
        if (inner) blocks.push(inner);
      }
      prevNonSpace = '}';
      continue;
    }
    if (!/\s/.test(ch)) {
      prevNonSpace = ch;
    }
  }
  return blocks;
}

function isLocalDockerHostSpec(rawHost) {
  const val = String(rawHost || '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  if (!val) return true;
  if (/^(?:unix|npipe):\/\//.test(val)) return true;
  const tcp = /^(?:tcp|http|https):\/\/(\[[^\]]+\]|[^:/?\s]+)/.exec(val);
  if (tcp) return isLoopbackHostValue(tcp[1]);
  return isLoopbackHostValue(val);
}

function quoteShellArgIfNeeded(tok) {
  const s = String(tok ?? '');
  if (!s) return '""';
  if (!/[\s"'`|&;<>()]/.test(s)) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function extractContainerExecInner(rest) {
  const tokens = tokenizeArgsSafe(rest);
  let i = 0;
  let remoteDaemon = false;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) { i += 1; continue; }
    if (!tok.startsWith('-')) break;
    const eqIdx = tok.indexOf('=');
    const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
    const eqVal = eqIdx > 0 ? tok.slice(eqIdx + 1) : '';
    if (flag === '-r' || flag === '--remote') {
      remoteDaemon = true;
      i += 1;
      continue;
    }
    if (DOCKER_GLOBAL_VALUE_FLAGS.has(flag)) {
      const val = eqIdx > 0 ? eqVal : (i + 1 < tokens.length ? tokens[i + 1] : '');
      if (flag === '-H' || flag === '--host' || flag === '--url') {
        if (!isLocalDockerHostSpec(val)) remoteDaemon = true;
      } else if (flag === '--context' || flag === '-c' || flag === '--connection') {
        if (val && !DOCKER_LOCAL_CONTEXTS.has(val.toLowerCase())) remoteDaemon = true;
      } else if (flag === '--identity') {
        remoteDaemon = true;
      }
      i += eqIdx > 0 ? 1 : 2;
      continue;
    }
    if (!tok.startsWith('--')) {
      const attachedHost = /^-H(.+)$/.exec(tok);
      if (attachedHost) {
        if (!isLocalDockerHostSpec(attachedHost[1])) remoteDaemon = true;
        i += 1;
        continue;
      }
      const attachedCtx = /^-c(.+)$/.exec(tok);
      if (attachedCtx) {
        if (!DOCKER_LOCAL_CONTEXTS.has(attachedCtx[1].toLowerCase())) remoteDaemon = true;
        i += 1;
        continue;
      }
      if (/^-[A-Za-z]*r[A-Za-z]*$/.test(tok)) {
        remoteDaemon = true;
        i += 1;
        continue;
      }
    }
    i += 1;
  }
  if (i >= tokens.length || tokens[i].toLowerCase() !== 'exec') return null;
  i += 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) { i += 1; continue; }
    if (tok === '--') { i += 1; break; }
    if (!tok.startsWith('-')) break;
    const eqIdx = tok.indexOf('=');
    const flag = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
    if (DOCKER_EXEC_VALUE_FLAGS.has(flag)) {
      i += eqIdx > 0 ? 1 : 2;
      continue;
    }
    if (/^-[euw].+/.test(tok) && !tok.startsWith('--')) {
      i += 1;
      continue;
    }
    i += 1;
  }
  if (i >= tokens.length) return null;
  const container = tokens[i];
  const innerTokens = tokens.slice(i + 1);
  if (innerTokens.length === 0) return null;
  return {
    container,
    remoteDaemon,
    innerProgram: innerTokens[0].toLowerCase(),
    innerArgs: innerTokens.slice(1),
    innerCommand: innerTokens.map(quoteShellArgIfNeeded).join(' ')
  };
}

function expandCommandText(rawCmd, { depth, inPowershell, inCmd, localDockerContainer = '', commands, state }) {
  const cleaned = stripStopParsingToken(rawCmd);
  if (!cleaned) return;

  const segments = splitSegmentsRespectQuotes(cleaned);
  for (const seg of segments) {
    const stages = splitPipelineRespectQuotes(seg);
    const parsedStages = stages.map((st) => ({ raw: st, head: parseStageHead(st) }));
    const pipelinePrograms = parsedStages.map((s) => s.head.program).filter(Boolean);
    const pipelineSqlTargets = parsedStages
      .filter((s) => SQL_CLIENT_PROGRAMS.has(s.head.program))
      .map((s) => ({ program: s.head.program, args: tokenizeArgsSafe(s.head.rest) }));

    for (let idx = 0; idx < parsedStages.length; idx += 1) {
      const { raw: stageRaw, head } = parsedStages[idx];
      const { program, rest } = head;
      if (!program) continue;

      // 管道直喂 iex / Invoke-Expression：例如 `'ri . -r -fo' | iex` 或 `echo "ri . -r -fo" | iex`
      if (
        (program === 'iex' || program === 'invoke-expression') &&
        !rest &&
        idx > 0 &&
        depth < MAX_RECURSION_DEPTH
      ) {
        const prevStage = parsedStages[idx - 1];
        let prevLit = extractQuotedLiteral(prevStage.raw);
        if (
          prevLit === null &&
          (prevStage.head.program === 'echo' ||
            prevStage.head.program === 'write-output' ||
            prevStage.head.program === 'printf')
        ) {
          prevLit = extractQuotedLiteral(prevStage.head.rest);
        }
        if (prevLit !== null) {
          expandCommandText(prevLit, {
            depth: depth + 1,
            inPowershell: true,
            inCmd,
            commands,
            state
          });
          continue;
        }
      }

      if ((program === 'docker' || program === 'podman') && depth < MAX_RECURSION_DEPTH) {
        const execInfo = extractContainerExecInner(rest);
        if (execInfo) {
          const hasRemoteContainerEnv = DOCKER_REMOTE_ENV_RE.test(rawCmd) || DOCKER_REMOTE_ENV_RE.test(stageRaw);
          const nextContainer = (execInfo.remoteDaemon || hasRemoteContainerEnv) ? '' : execInfo.container;
          expandCommandText(execInfo.innerCommand, {
            depth: depth + 1,
            inPowershell: false,
            inCmd: false,
            localDockerContainer: nextContainer,
            commands,
            state
          });
          continue;
        }
      }

      if (program === 'powershell' || program === 'pwsh') {
        const inner = extractPowershellInner(rest);
        if (inner.kind === 'encoded') {
          const decodedRes = decodePowershellEncodedCommand(inner.payload);
          if (!decodedRes.ok) {
            state.invalidEncodedCommand = true;
            state.invalidReason = decodedRes.reason;
            return;
          }
          if (depth < MAX_RECURSION_DEPTH) {
            expandCommandText(decodedRes.decoded, {
              depth: depth + 1,
              inPowershell: true,
              inCmd,
              commands,
              state
            });
          }
          continue;
        }
        if (inner.kind === 'command') {
          if (depth < MAX_RECURSION_DEPTH) {
            expandCommandText(inner.payload, {
              depth: depth + 1,
              inPowershell: true,
              inCmd,
              commands,
              state
            });
          }
          continue;
        }
        if (inner.kind === 'file') {
          continue;
        }
      }

      if (program === 'cmd' || program === 'bash' || program === 'sh' || program === 'zsh') {
        const inner = extractCmdOrPosixShellInner(program, rest);
        if (inner && depth < MAX_RECURSION_DEPTH) {
          expandCommandText(inner, {
            depth: depth + 1,
            inPowershell,
            inCmd: program === 'cmd' ? true : inCmd,
            localDockerContainer,
            commands,
            state
          });
          continue;
        }
      }

      if (program === 'iex' || program === 'invoke-expression') {
        const inner = extractIexInner(rest);
        if (inner && depth < MAX_RECURSION_DEPTH) {
          expandCommandText(inner, {
            depth: depth + 1,
            inPowershell: true,
            inCmd,
            commands,
            state
          });
          continue;
        }
      }

      const args = tokenizeArgsSafe(rest);
      const canonicalProgram = ALIAS_MAP[program] || program;
      commands.push({
        text: stageRaw,
        lower: stageRaw.toLowerCase(),
        program,
        canonicalProgram,
        args,
        rawRest: rest,
        pipelinePrograms,
        pipelineSqlTargets,
        localDockerContainer,
        inPowershell: Boolean(inPowershell),
        inCmd: Boolean(inCmd)
      });

      if (depth < MAX_RECURSION_DEPTH) {
        const blocks = extractEmbeddedBlocks(stageRaw);
        for (const blk of blocks) {
          expandCommandText(blk, {
            depth: depth + 1,
            inPowershell: Boolean(inPowershell || blk.includes('$')),
            inCmd,
            commands,
            state
          });
          if (state.invalidEncodedCommand) return;
        }
      }
    }
  }
}

/**
 * 归一化并解码 Shell / PowerShell 命令行（纯内存解析，E2）
 * @param {string} rawCmd
 */
export function normalizeCommand(rawCmd) {
  const raw = String(rawCmd || '');
  const state = { invalidEncodedCommand: false, invalidReason: '' };
  const commands = [];
  if (raw.trim()) {
    expandCommandText(raw, {
      depth: 0,
      inPowershell: false,
      inCmd: false,
      commands,
      state
    });
  }
  return {
    raw,
    invalidEncodedCommand: state.invalidEncodedCommand,
    invalidReason: state.invalidReason,
    commands
  };
}

// ============================================================================
// 路径解析、工作区边界判定与系统临时目录豁免
// ============================================================================

function resolvePathContext(payload, args) {
  const cwdCandidate = [
    payload?.cwd,
    payload?.workspaceRoot,
    Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '',
    args?.Cwd ?? args?.cwd
  ].find((v) => typeof v === 'string' && v.trim()) || '';

  const wsList = [];
  const seen = new Set();
  const pushWs = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const resolved = resolve(raw.trim());
    const key = resolved.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    wsList.push(resolved);
  };

  pushWs(payload?.workspaceRoot);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) pushWs(p);
  }
  if (wsList.length === 0 && cwdCandidate) {
    pushWs(cwdCandidate);
  }

  return {
    cwdBase: cwdCandidate ? resolve(cwdCandidate.trim()) : '',
    workspaceRoots: wsList,
    primaryWorkspaceRoot: wsList[0] || ''
  };
}

function isInsideDir(rootDir, targetAbs) {
  const rel = relative(rootDir, targetAbs).replace(/\\/g, '/');
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function findNearestExistingPath(absPath) {
  let cur = absPath;
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(cur)) return cur;
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return '';
}

function hasUnexpandedVarOrTilde(rawTarget) {
  const s = String(rawTarget || '').trim();
  if (!s) return true;
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) return true;
  if (/^\$env:/i.test(s) || /\$[A-Za-z_{]/.test(s)) return true;
  if (/%[^%]+%/.test(s)) return true;
  return false;
}

function findClosingParenIdx(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i += 1) {
    if (str[i] === '(') depth += 1;
    else if (str[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function unwrapTargetToken(rawTarget) {
  let s = String(rawTarget ?? '').trim();
  for (let round = 0; round < 12; round += 1) {
    const prev = s;
    if (s.startsWith('@(') && findClosingParenIdx(s, 1) === s.length - 1) {
      s = s.slice(2, -1).trim();
      continue;
    }
    if (s.startsWith('(') && findClosingParenIdx(s, 0) === s.length - 1) {
      s = s.slice(1, -1).trim();
      continue;
    }
    if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
      const span = readQuotedSpan(s, 0);
      if (span.closed && span.endIdx === s.length - 1) {
        s = span.unquoted.trim();
        continue;
      }
    }
    const strippedProvider = s.replace(/^[A-Za-z0-9_.\\]+::/, '').trim();
    if (strippedProvider !== s) {
      s = strippedProvider;
      continue;
    }
    if (s === prev) break;
  }
  return s.trim();
}

function isPosixTempSubpath(rawTarget) {
  const norm = String(rawTarget || '').trim().replace(/\\/g, '/');
  if (!norm.startsWith('/tmp/')) return false;
  const sub = norm.slice('/tmp/'.length).replace(/\/+$/, '');
  if (!sub || hasUnexpandedVarOrTilde(sub)) return false;
  const resolved = posix.resolve('/', norm);
  return resolved.startsWith('/tmp/') && resolved !== '/tmp';
}

function isEnvTempSubpath(rawTarget) {
  const norm = String(rawTarget || '').trim().replace(/\\/g, '/');
  const m = /^(?:\$env:(?:temp|tmp)|\$(?:temp|tmp)|%(?:temp|tmp)%)\/(.+)$/i.exec(norm);
  if (!m || !m[1]) return false;
  const sub = m[1].replace(/\/+$/, '');
  if (!sub || sub === '.' || hasUnexpandedVarOrTilde(sub)) return false;
  const resolved = posix.resolve('/__env_temp__', sub);
  return resolved.startsWith('/__env_temp__/') && resolved !== '/__env_temp__';
}

function isSystemTempTarget(rawTarget) {
  const trimmed = unwrapTargetToken(rawTarget);
  if (!trimmed) return false;
  if (isPosixTempSubpath(trimmed) || isEnvTempSubpath(trimmed)) {
    return !containsDotGitSegment(trimmed);
  }
  if (hasUnexpandedVarOrTilde(trimmed)) return false;

  // 仅允许显式绝对路径命中系统临时目录，禁止相对路径（如 ../outside-dir）借父级恰好在 tmpdir 中而逃逸工作区边界
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  const isPosixAbs = trimmed.startsWith('/') && !trimmed.startsWith('//');
  if (!isWinAbs && !isPosixAbs) return false;

  const sysTmp = resolve(tmpdir());
  const abs = resolve(trimmed);
  if (abs.toLowerCase() === sysTmp.toLowerCase()) return false;
  if (!isInsideDir(sysTmp, abs)) return false;
  if (containsDotGitSegment(relative(sysTmp, abs))) return false;
  if (existsSync(sysTmp)) {
    const nearest = findNearestExistingPath(abs);
    if (nearest) {
      try {
        if (!isInsideDir(realpathSync(sysTmp), realpathSync(nearest))) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

function containsDotGitSegment(pathStr) {
  const segs = String(pathStr || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return segs.some((s) => s.toLowerCase() === '.git');
}

function stripTrailingWildcard(rawTarget) {
  const s = String(rawTarget || '').trim();
  if (!/[*?]/.test(s)) {
    return { basePath: s, hasWildcardDotGit: false, hasPostWildcardParent: false };
  }
  const norm = s.replace(/\\/g, '/');
  const segs = norm.split('/');
  const prefixSegs = [];
  let seenWildcard = false;
  let hasPostWildcardParent = false;
  let hasWildcardDotGit = false;
  for (const seg of segs) {
    const lowerSeg = seg.toLowerCase();
    if (
      (lowerSeg.startsWith('.') || (/^[?*]/.test(lowerSeg) && lowerSeg.endsWith('git'))) &&
      matchSegmentWildcard(lowerSeg, '.git')
    ) {
      hasWildcardDotGit = true;
    }
    if (seenWildcard) {
      if (seg === '..') hasPostWildcardParent = true;
      continue;
    }
    if (/[*?]/.test(seg)) {
      seenWildcard = true;
      continue;
    }
    prefixSegs.push(seg);
  }
  let basePath = prefixSegs.join('/');
  if (/^[A-Za-z]:$/.test(basePath) && /^[A-Za-z]:\//.test(norm)) {
    basePath = `${basePath}/`;
  }
  if (norm.startsWith('/') && !basePath.startsWith('/')) basePath = `/${basePath}`;
  if (!basePath) basePath = '.';
  return { basePath, hasWildcardDotGit, hasPostWildcardParent };
}

/**
 * 判定目标路径是否在安全工作区内部（且非工作区根自身、不含 .git 路径段、无未展开变量与越界符号链接）
 * @returns {{ safe: boolean, relPath: string, workspaceRoot: string, reason: string }}
 */
function inspectTargetWithinWorkspace(rawTarget, pathCtx, { allowWorkspaceRootSelf = false } = {}) {
  const trimmed = unwrapTargetToken(rawTarget);
  if (!trimmed) {
    return { safe: false, relPath: '', workspaceRoot: '', reason: '目标路径为空' };
  }
  if (hasUnexpandedVarOrTilde(trimmed)) {
    return { safe: false, relPath: '', workspaceRoot: '', reason: `含未展开环境变量或主目录符号 (${trimmed})` };
  }
  if (/^[A-Za-z]:$/.test(trimmed) || /^[A-Za-z]:[^\\/]/.test(trimmed)) {
    return { safe: false, relPath: '', workspaceRoot: '', reason: `驱动器路径或歧义路径 (${trimmed})` };
  }
  if (/^(?:\/+|\\+|[A-Za-z]:[\\/]+)$/.test(trimmed)) {
    return { safe: false, relPath: '', workspaceRoot: '', reason: `指向系统根目录或盘符根 (${trimmed})` };
  }
  if (trimmed.startsWith('\\\\')) {
    return { safe: false, relPath: '', workspaceRoot: '', reason: `网络 UNC 路径 (${trimmed})` };
  }

  const { basePath, hasWildcardDotGit, hasPostWildcardParent } = stripTrailingWildcard(trimmed);
  if (hasPostWildcardParent) {
    return { safe: false, isWorkspaceRootOrGit: true, relPath: '..', workspaceRoot: '', reason: `通配符后包含上级目录穿越 (${trimmed})` };
  }
  if (hasWildcardDotGit || containsDotGitSegment(basePath)) {
    return { safe: false, isWorkspaceRootOrGit: true, relPath: '', workspaceRoot: '', reason: `目标包含 .git 保护路径 (${trimmed})` };
  }
  if (/^(?:\/+|\\+|[A-Za-z]:[\\/]*)$/.test(basePath)) {
    return { safe: false, isWorkspaceRootOrGit: false, relPath: '', workspaceRoot: '', reason: `通配符指向根目录 (${trimmed})` };
  }

  if (pathCtx.workspaceRoots.length === 0 || !pathCtx.cwdBase) {
    return { safe: false, relPath: '', workspaceRoot: '', reason: '缺少有效工作区上下文，按工作区外拦截' };
  }

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(basePath);
  const isPosixAbs = basePath.startsWith('/');
  if (isPosixAbs) {
    const hasPosixWs = pathCtx.workspaceRoots.some((r) => r.startsWith('/'));
    if (!hasPosixWs) {
      return { safe: false, relPath: '', workspaceRoot: '', reason: `POSIX 绝对路径位于当前工作区外 (${trimmed})` };
    }
  }

  const absTarget = isWinAbs || isPosixAbs ? resolve(basePath) : resolve(pathCtx.cwdBase, basePath);

  for (const wsRoot of pathCtx.workspaceRoots) {
    // 若目标路径恰好是工作区根的祖先目录（如 rm -rf ..），删除它会连带抹除整个工作区
    if (isInsideDir(absTarget, wsRoot) && absTarget.toLowerCase() !== wsRoot.toLowerCase()) {
      return {
        safe: false,
        isWorkspaceRootOrGit: true,
        relPath: '..',
        workspaceRoot: wsRoot,
        reason: `目标为工作区上级祖先目录 (${trimmed})，删除将波及整个工作区`
      };
    }
    if (!isInsideDir(wsRoot, absTarget)) continue;
    const rel = relative(wsRoot, absTarget).replace(/\\/g, '/');
    const isRootSelf = rel === '' || rel === '.';
    if (isRootSelf && !allowWorkspaceRootSelf) {
      return {
        safe: false,
        isWorkspaceRootOrGit: true,
        relPath: '.',
        workspaceRoot: wsRoot,
        reason: `禁止递归删除工作区根目录自身 (${trimmed})`
      };
    }
    if (containsDotGitSegment(rel)) {
      return {
        safe: false,
        isWorkspaceRootOrGit: true,
        relPath: rel,
        workspaceRoot: wsRoot,
        reason: `目标命中工作区内 .git 目录 (${trimmed})`
      };
    }
    if (existsSync(wsRoot)) {
      const nearest = findNearestExistingPath(absTarget);
      if (nearest) {
        try {
          const realWs = realpathSync(wsRoot);
          const realNearest = realpathSync(nearest);
          if (!isInsideDir(realWs, realNearest)) {
            return { safe: false, isWorkspaceRootOrGit: false, relPath: '', workspaceRoot: wsRoot, reason: `符号链接越界到工作区之外 (${trimmed})` };
          }
          const realRel = relative(realWs, realNearest).replace(/\\/g, '/');
          if (containsDotGitSegment(realRel)) {
            return { safe: false, isWorkspaceRootOrGit: true, relPath: realRel, workspaceRoot: wsRoot, reason: `符号链接命中 .git 目录 (${trimmed})` };
          }
        } catch {
          return { safe: false, isWorkspaceRootOrGit: false, relPath: '', workspaceRoot: wsRoot, reason: `符号链接路径解析失败 (${trimmed})` };
        }
      }
    }
    return { safe: true, isWorkspaceRootOrGit: false, relPath: rel, workspaceRoot: wsRoot, reason: '' };
  }

  return { safe: false, isWorkspaceRootOrGit: false, relPath: '', workspaceRoot: '', reason: `目标路径位于工作区之外 (${trimmed})` };
}

function splitCommaTargets(argsList) {
  // 合并被空格拆开的未闭合 @(...) / (...) 参数片段（例如 @('C:\outside', 'dist/')）
  const coalesced = [];
  let pending = '';
  let parenBalance = 0;
  for (const rawItem of argsList) {
    const part = String(rawItem || '').trim();
    if (!part) continue;
    if (pending) {
      pending += ` ${part}`;
      for (const ch of part) {
        if (ch === '(') parenBalance += 1;
        else if (ch === ')' && parenBalance > 0) parenBalance -= 1;
      }
      if (parenBalance === 0) {
        coalesced.push(pending);
        pending = '';
      }
      continue;
    }
    if (/^@?\(/.test(part)) {
      let bal = 0;
      for (const ch of part) {
        if (ch === '(') bal += 1;
        else if (ch === ')' && bal > 0) bal -= 1;
      }
      if (bal > 0) {
        pending = part;
        parenBalance = bal;
        continue;
      }
    }
    coalesced.push(part);
  }
  if (pending) coalesced.push(pending);

  const out = [];
  for (const item of coalesced) {
    const clean = unwrapTargetToken(item);
    if (!clean) continue;
    if (clean.includes(',') && !existsSync(clean)) {
      for (const part of clean.split(',')) {
        const sub = unwrapTargetToken(part);
        if (sub) out.push(sub);
      }
    } else {
      out.push(clean);
    }
  }
  return out;
}

// ============================================================================
// 规则 1：FS 越界强删 (safety_fence_fs)
// ============================================================================

function parseUnixRm(args) {
  let recursive = false;
  const targets = [];
  let afterDoubleDash = false;

  for (const tok of args) {
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      const lower = tok.toLowerCase();
      if (lower === '--recursive' || lower === '-recurse') {
        recursive = true;
      } else if (!lower.startsWith('--') && /^-[a-zA-Z]+$/.test(tok) && /[rR]/.test(tok)) {
        recursive = true;
      }
      continue;
    }
    targets.push(tok);
  }
  return { recursive, targets };
}

function parsePowershellRemoveItem(args) {
  let recursive = false;
  let force = false;
  const rawTargets = [];

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    const colonOrEq = /^([^:=]+)[:=]([\s\S]*)$/.exec(tok);
    const flagPart = colonOrEq ? colonOrEq[1] : tok;
    const inlineVal = colonOrEq ? colonOrEq[2] : null;

    if (flagPart.startsWith('-')) {
      if (PS_RECURSE_FLAG_RE.test(flagPart)) {
        recursive = true;
        continue;
      }
      if (PS_FORCE_FLAG_RE.test(flagPart)) {
        force = true;
        continue;
      }
      if (PS_PATH_FLAG_RE.test(flagPart) || PS_LITERAL_PATH_FLAG_RE.test(flagPart)) {
        if (inlineVal !== null) {
          if (inlineVal) rawTargets.push(inlineVal);
        } else if (i + 1 < args.length) {
          rawTargets.push(args[i + 1]);
          i += 1;
        }
        continue;
      }
      if (PS_RM_VALUE_FLAG_RE.test(flagPart)) {
        if (inlineVal === null) i += 1;
        continue;
      }
      continue;
    }
    rawTargets.push(tok);
  }
  return { recursive, force, targets: splitCommaTargets(rawTargets) };
}

function parseFindDelete(args) {
  let hasDelete = false;
  const targets = [];
  let inPaths = true;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (tok === '-delete') {
      hasDelete = true;
      inPaths = false;
      continue;
    }
    if (inPaths && targets.length === 0) {
      if (/^-(?:[HLP]|O[0-3])$/.test(tok)) {
        continue;
      }
      if (tok === '-D') {
        if (i + 1 < args.length) i += 1;
        continue;
      }
    }
    if (inPaths && (tok.startsWith('-') || tok === '(' || tok === '!')) {
      inPaths = false;
      continue;
    }
    if (inPaths) targets.push(tok);
  }
  if (hasDelete && targets.length === 0) targets.push('.');
  return { hasDelete, targets };
}

function parseTruncateZero(args) {
  let isZeroSize = false;
  const targets = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      const lower = tok.toLowerCase();
      if (lower === '-s' || lower === '--size') {
        const val = i + 1 < args.length ? String(args[i + 1] || '').trim() : '';
        if (/^0[a-zA-Z]*$/.test(val)) isZeroSize = true;
        i += 1;
        continue;
      }
      const inlineMatch = /^(?:-s|--size=?)([\s\S]+)$/i.exec(lower);
      if (inlineMatch) {
        if (/^0[a-zA-Z]*$/.test(inlineMatch[1].trim())) isZeroSize = true;
        continue;
      }
      if (lower === '-r' || lower === '--reference') {
        i += 1;
      }
      continue;
    }
    targets.push(tok);
  }
  return { isZeroSize, targets };
}

function parseCmdRd(args) {
  let hasSlashS = false;
  const targets = [];
  for (const tok of args) {
    if (!tok) continue;
    if (/^(?:\/[sq])+$/i.test(tok)) {
      if (/s/i.test(tok)) hasSlashS = true;
      continue;
    }
    if (/^(?:\/[a-z?])+$/i.test(tok)) continue;
    targets.push(tok);
  }
  return { hasSlashS, targets };
}

function evaluateFsTargets(targets, pathCtx, cmdLabel) {
  if (!targets || targets.length === 0) {
    return {
      rule: 'safety_fence_fs',
      defaultAction: 'deny',
      summary: `${cmdLabel} 未明确列出工作区内安全目标，默认拦截`,
      reason: `【天工安全围栏·FS 保护】已拦截高危删除命令（${cmdLabel}）：无法确认目标均位于安全工作区子目录或系统临时目录。如确需执行，请在消息中加入 #allow-danger 单次放行。`
    };
  }
  for (const rawT of targets) {
    const t = unwrapTargetToken(rawT);
    if (containsDotGitSegment(t)) {
      return {
        rule: 'safety_fence_fs',
        defaultAction: 'deny',
        summary: `${cmdLabel} 命中高危目标：目标包含 .git 保护路径 (${t})`,
        reason: `【天工安全围栏·FS 保护】已拦截高危删除命令（${cmdLabel}）：目标包含 .git 保护路径 (${t})。如确需执行，请在消息中加入 #allow-danger 单次放行。`
      };
    }
    const check = inspectTargetWithinWorkspace(t, pathCtx, { allowWorkspaceRootSelf: false });
    if (check.safe) continue;
    // 目标为工作区根自身、祖先目录或命中 .git 时，即使工作区位于系统临时目录下也绝不豁免
    if (!check.isWorkspaceRootOrGit && isSystemTempTarget(t)) {
      continue;
    }
    return {
      rule: 'safety_fence_fs',
      defaultAction: 'deny',
      summary: `${cmdLabel} 命中高危目标：${check.reason}`,
      reason: `【天工安全围栏·FS 保护】已拦截高危删除命令（${cmdLabel}）：${check.reason}。工作区内常规构建产物（如 dist/、node_modules）与系统临时目录允许清理；如确需执行，请在消息中加入 #allow-danger 单次放行。`
    };
  }
  return null;
}

function checkFsRule(cmd, pathCtx) {
  const { program, canonicalProgram, args } = cmd;

  // 1) CMD rd / rmdir /s（含 /q 及无空格连写 /s/q）
  if ((program === 'rd' || program === 'rmdir') && args.some((a) => /^(?:\/[sq])+$/i.test(a) && /s/i.test(a))) {
    const parsed = parseCmdRd(args);
    if (parsed.hasSlashS) {
      return evaluateFsTargets(parsed.targets, pathCtx, `${program} /s`);
    }
  }

  // 2) Unix rm 与 PowerShell Remove-Item 规则无条件双轨并行，任一命中即拦截
  if (program === 'rm') {
    const unixParsed = parseUnixRm(args);
    if (unixParsed.recursive) {
      const hit = evaluateFsTargets(unixParsed.targets, pathCtx, 'rm -r');
      if (hit) return hit;
    }
    const psParsed = parsePowershellRemoveItem(args);
    if (psParsed.recursive) {
      const hit = evaluateFsTargets(psParsed.targets, pathCtx, 'Remove-Item -Recurse');
      if (hit) return hit;
    }
    if (psParsed.force && psParsed.targets.some((t) => containsDotGitSegment(t))) {
      return {
        rule: 'safety_fence_fs',
        defaultAction: 'deny',
        summary: 'PowerShell rm 对 .git 带 -Force/-fo 强制删除',
        reason: '【天工安全围栏·FS 保护】已拦截对 .git 目录执行带 -Force 的删除操作。如确需执行，请在消息中加入 #allow-danger 单次放行。'
      };
    }
    return null;
  }

  // 3) PowerShell Remove-Item 及别名（ri / rd / del / erase）与 PowerShell 下 rmdir -Recurse
  if (canonicalProgram === 'remove-item' || program === 'rmdir') {
    const psParsed = parsePowershellRemoveItem(args);
    if (psParsed.recursive) {
      return evaluateFsTargets(psParsed.targets, pathCtx, `${program} -Recurse`);
    }
    if (psParsed.force && psParsed.targets.some((t) => containsDotGitSegment(t))) {
      return {
        rule: 'safety_fence_fs',
        defaultAction: 'deny',
        summary: `${program} 对 .git 带 -Force/-fo 强制删除`,
        reason: `【天工安全围栏·FS 保护】已拦截通过 ${program} 对 .git 目录执行带 -Force/-fo 的删除操作。如确需执行，请在消息中加入 #allow-danger 单次放行。`
      };
    }
    return null;
  }

  // 4) find ... -delete
  if (program === 'find') {
    const parsed = parseFindDelete(args);
    if (parsed.hasDelete) {
      return evaluateFsTargets(parsed.targets, pathCtx, 'find -delete');
    }
    return null;
  }

  // 5) truncate -s 0
  if (program === 'truncate') {
    const parsed = parseTruncateZero(args);
    if (parsed.isZeroSize) {
      return evaluateFsTargets(parsed.targets, pathCtx, 'truncate -s 0');
    }
  }

  return null;
}

// ============================================================================
// 规则 2：SEC 明文读凭据 (safety_fence_secret)
// ============================================================================

function cleanSecTarget(rawTarget) {
  const noRedir = String(rawTarget || '').trim().replace(/^\d*<+/, '');
  return unwrapTargetToken(noRedir);
}

function parseSecReadTargets(cmd) {
  const { canonicalProgram, program, inPowershell, args } = cmd;
  const rawTargets = [];

  if (canonicalProgram === 'get-content') {
    const psValueFlagRe = (program === 'cat' && !inPowershell)
      ? PS_GC_FULL_VALUE_FLAG_RE
      : PS_GC_VALUE_FLAG_RE;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i];
      if (!tok) continue;
      const colonOrEq = /^([^:=]+)[:=]([\s\S]*)$/.exec(tok);
      const flagPart = colonOrEq ? colonOrEq[1] : tok;
      const inlineVal = colonOrEq ? colonOrEq[2] : null;
      if (flagPart.startsWith('-') && flagPart !== '-') {
        if (PS_PATH_FLAG_RE.test(flagPart) || PS_LITERAL_PATH_FLAG_RE.test(flagPart)) {
          if (inlineVal !== null) {
            if (inlineVal) rawTargets.push(inlineVal);
          } else if (i + 1 < args.length) {
            rawTargets.push(args[i + 1]);
            i += 1;
          }
          continue;
        }
        if (psValueFlagRe.test(flagPart) && inlineVal === null) {
          i += 1;
        }
        continue;
      }
      rawTargets.push(tok);
    }
    return splitCommaTargets(rawTargets).map(cleanSecTarget).filter(Boolean);
  }

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      const lower = tok.toLowerCase();
      if (
        (lower === '-n' || lower === '-c' || lower === '--lines' || lower === '--bytes') &&
        i + 1 < args.length &&
        /^[+-]?\d/.test(args[i + 1])
      ) {
        i += 1;
      }
      continue;
    }
    rawTargets.push(tok);
  }
  return rawTargets.map(cleanSecTarget).filter(Boolean);
}

function getFileBasename(rawTarget) {
  const clean = String(rawTarget || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function isSensitiveSecretFilename(rawTarget) {
  const base = getFileBasename(rawTarget).toLowerCase();
  if (!base) return false;
  if (SEC_EXEMPT_SUFFIX_RE.test(base)) return false;

  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key')) return true;
  if (base === 'id_rsa' || base === 'id_ed25519') return true;
  if (/^credentials.*\.json$/i.test(base)) return true;

  if (base.includes('*') || base.includes('?')) {
    const matchDotEnv =
      base.startsWith('.env') ||
      (base.startsWith('.') && matchSegmentWildcard(base, '.env')) ||
      /\.env/i.test(base);
    const matchSshKey =
      /^(?:id_|.*(?:rsa|ed25519))/i.test(base) &&
      (matchSegmentWildcard(base, 'id_rsa') || matchSegmentWildcard(base, 'id_ed25519'));
    const matchCredJson =
      /^cred/i.test(base) &&
      (matchSegmentWildcard(base, 'credentials.json') || /^credentials.*\.json[*?]*$/i.test(base));
    const matchPemKey = /\.(?:pem|key)[*?]*$/i.test(base);
    if (matchDotEnv || matchSshKey || matchCredJson || matchPemKey) {
      return true;
    }
  }
  return false;
}

function isIgnoredByHygienePaths(relPath, ignorePaths) {
  if (!relPath || !Array.isArray(ignorePaths) || ignorePaths.length === 0) return false;
  const norm = normalizeSlashes(relPath).replace(/\/+$/, '');
  if (!norm) return false;
  const lowerNorm = norm.toLowerCase();
  const base = norm.includes('/') ? norm.slice(norm.lastIndexOf('/') + 1).toLowerCase() : lowerNorm;

  for (const pat of ignorePaths) {
    if (typeof pat !== 'string' || !pat.trim()) continue;
    const cleanPat = normalizeSlashes(pat).replace(/\/+$/, '');
    if (!cleanPat) continue;
    if (!cleanPat.includes('*') && !cleanPat.includes('?')) {
      const lowerPat = cleanPat.toLowerCase();
      if (lowerNorm === lowerPat || lowerNorm.startsWith(`${lowerPat}/`) || base === lowerPat) {
        return true;
      }
    } else if (matchGlob(cleanPat, norm)) {
      return true;
    }
  }
  return false;
}

function checkSecRule(cmd, pathCtx, hygieneCache) {
  if (!SEC_READ_PROGRAMS.has(cmd.canonicalProgram)) return null;
  const targets = parseSecReadTargets(cmd);
  if (targets.length === 0) return null;

  for (const t of targets) {
    if (!isSensitiveSecretFilename(t)) continue;

    // 只有确实落在工作区内部的目标才允许查询 .tiangong/hygiene.json 的 ignorePaths 豁免
    const wsCheck = inspectTargetWithinWorkspace(t, pathCtx, { allowWorkspaceRootSelf: false });
    if (wsCheck.safe && wsCheck.workspaceRoot && wsCheck.relPath) {
      let ignorePaths = hygieneCache.get(wsCheck.workspaceRoot);
      if (ignorePaths === undefined) {
        ignorePaths = loadProjectHygieneConfig(wsCheck.workspaceRoot)?.ignorePaths || [];
        hygieneCache.set(wsCheck.workspaceRoot, ignorePaths);
      }
      if (isIgnoredByHygienePaths(wsCheck.relPath, ignorePaths)) {
        continue;
      }
    }

    return {
      rule: 'safety_fence_secret',
      defaultAction: 'deny',
      summary: `${cmd.program} 尝试明文读取凭据文件 (${t})`,
      reason: `【天工安全围栏·凭据保护】已拦截明文读取敏感凭据文件（${t}）。示例模板（.env.example/.sample/.template/.dist）及项目 .tiangong/hygiene.json 显式忽略路径可豁免；如确需读取，请在消息中加入 #allow-danger 单次放行。`
    };
  }
  return null;
}

// ============================================================================
// 规则 3：SQL 破坏 (safety_fence_sql)
// ============================================================================

function stripSqlComments(sql) {
  const src = String(sql || '');
  let out = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote && src[i + 1] === quote) {
        out += ch + ch;
        i += 1;
        continue;
      }
      if (ch === '\\' && quote === "'" && i + 1 < src.length) {
        out += ch + src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '-' && src[i + 1] === '-') {
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
        i += 1;
      }
      out += ' ';
      if (i < src.length) out += src[i];
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const closeIdx = src.indexOf('*/', i + 2);
      if (closeIdx !== -1) {
        out += ' ';
        i = closeIdx + 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function splitSqlStatements(text) {
  const src = String(text || '');
  const stmts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote && src[i + 1] === quote) {
        cur += ch + ch;
        i += 1;
        continue;
      }
      if (ch === '\\' && quote === "'" && src[i + 1]) {
        cur += ch + src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';') {
      if (cur.trim()) stmts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

function collectSqlInspectChunks(cmd) {
  const chunks = [];
  const tokens = cmd.args || [];
  for (const tok of tokens) {
    if (/\s/.test(tok) && /\b(?:drop|truncate|delete)\b/i.test(tok)) {
      chunks.push(tok);
    }
  }
  if (chunks.length === 0) {
    chunks.push(tokens.join(' ') || cmd.text);
  }
  return chunks;
}

function isLoopbackHostValue(rawHost) {
  const clean = String(rawHost || '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();
  if (!clean) return false;
  if (SQL_LOOPBACK_HOSTS.has(clean)) return true;
  if (clean.startsWith('[')) {
    const endBracket = clean.indexOf(']');
    if (endBracket > 0) {
      return SQL_LOOPBACK_HOSTS.has(clean.slice(0, endBracket + 1));
    }
  }
  const colonIdx = clean.indexOf(':');
  if (colonIdx > 0 && !clean.includes(':', colonIdx + 1)) {
    return SQL_LOOPBACK_HOSTS.has(clean.slice(0, colonIdx));
  }
  return false;
}

function isSingleSqlTargetSafeLocalEnv(program, args, sqlChunks, { localDockerContainer = '' } = {}) {
  const localDbFiles = [];
  const candidateDbNames = [];
  let hasLocalHost = false;
  let hasRemoteHost = false;

  const recordHost = (rawHost) => {
    if (isLoopbackHostValue(rawHost)) hasLocalHost = true;
    else if (String(rawHost || '').trim()) hasRemoteHost = true;
  };

  for (let i = 0; i < args.length; i += 1) {
    const tok = String(args[i] || '');
    const lower = tok.toLowerCase();

    // 过滤 -c / -e / -Q / --execute / --command 的 SQL 语句参数，避免注释伪造 .db 或主机
    if (
      tok === '-c' ||
      tok === '-e' ||
      tok === '-Q' ||
      lower === '--execute' ||
      lower === '--command'
    ) {
      if (i + 1 < args.length) i += 1;
      continue;
    }
    if (/^(?:-c|-e|-Q|--execute|--command)(?:=|:)[\s\S]*$/i.test(tok)) {
      continue;
    }

    if ((tok === '-h' || tok === '-S' || lower === '--host' || lower === '--server') && i + 1 < args.length) {
      recordHost(args[i + 1]);
      i += 1;
      continue;
    }
    const hostEq = /^(?:-h|-S|--host|--server)=([\s\S]+)$/i.exec(tok);
    if (hostEq) {
      recordHost(hostEq[1]);
      continue;
    }
    if (
      (tok.startsWith('-h') || tok.startsWith('-S')) &&
      tok.length > 2 &&
      !tok.startsWith('--') &&
      program !== 'sqlite3' &&
      !/^-(?:help|html|header)$/i.test(tok)
    ) {
      recordHost(tok.slice(2));
      continue;
    }
    const uriHostMatch = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb|clickhouse):\/\/(?:[^/@\s'"]+@)?(\[[^\]]+\]|[^:/?\s'"]+)/i.exec(tok);
    if (uriHostMatch) {
      recordHost(uriHostMatch[1]);
    }

    if ((lower === '-d' || lower === '--database' || lower === '--dbname') && i + 1 < args.length) {
      candidateDbNames.push(args[i + 1]);
      i += 1;
      continue;
    }
    const dbEq = /^(?:--database|--dbname)=([\s\S]+)$/i.exec(tok);
    if (dbEq) {
      candidateDbNames.push(dbEq[1]);
      continue;
    }
    const uriDbMatch = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb|clickhouse):\/\/[^/\s]+\/([^?\s'"]+)/i.exec(tok);
    if (uriDbMatch) {
      candidateDbNames.push(uriDbMatch[1]);
      continue;
    }

    const fileMatch = SQL_EXACT_LOCAL_FILE_RE.exec(tok);
    if (fileMatch && !/^https?:\/\//i.test(fileMatch[1])) {
      localDbFiles.push(fileMatch[1]);
    }
  }

  // 对已去外层 Shell 引号的 SQL chunk 剥注释后校验全部 DROP DATABASE 目标库名与是否含其他破坏性语句
  // 严格统计 DROP DATABASE 总数，任何未能解析为纯 ASCII 标识符的语句（如 $PROD_DB、中文引号库名等）一律 Fail-Closed
  const dropDbRe = /\bDROP\s+DATABASE\s+(?:IF\s+EXISTS\s+)?(?:[`"\[]?([A-Za-z0-9_.-]+)[`"\]]?)(?=$|[\s;,])/gi;
  const dropDbNames = [];
  let hasNonDropDbDestructiveStmt = false;
  let hasUnparsedDropDbStmt = false;
  for (const chunk of sqlChunks) {
    const strippedChunk = stripSqlComments(chunk);
    const totalDropDbStmts = (strippedChunk.match(/\bDROP\s+DATABASE\b/gi) || []).length;
    dropDbRe.lastIndex = 0;
    let matchedInChunk = 0;
    let dropDbMatch;
    while ((dropDbMatch = dropDbRe.exec(strippedChunk)) !== null) {
      dropDbNames.push(dropDbMatch[1]);
      matchedInChunk += 1;
    }
    if (matchedInChunk !== totalDropDbStmts) {
      hasUnparsedDropDbStmt = true;
    }
    for (const stmt of splitSqlStatements(strippedChunk)) {
      if (/\bDROP\s+(?:TEMPORARY\s+)?(?:TABLE|SCHEMA|USER|ROLE|VIEW)\b/i.test(stmt)) {
        hasNonDropDbDestructiveStmt = true;
      } else if (/\bTRUNCATE\s+TABLE\b/i.test(stmt) || (program !== 'truncate' && /\bTRUNCATE\s+(?!-)[A-Za-z_`"\[]/i.test(stmt))) {
        hasNonDropDbDestructiveStmt = true;
      } else {
        const delMatch = /\bDELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE)\s+)*FROM\s+[`"\[\]A-Za-z0-9_.-]+([\s\S]*)$/i.exec(stmt);
        if (delMatch && !/\bWHERE\b/i.test(delMatch[1] || '')) {
          hasNonDropDbDestructiveStmt = true;
        }
      }
    }
  }
  if (hasUnparsedDropDbStmt || dropDbNames.some((name) => !SQL_SAFE_ENV_NAME_RE.test(name))) {
    return false;
  }

  // 本地隔离测试容器内直连 unix socket（无显式远端 -h）视为本地主机
  if (!hasRemoteHost && !hasLocalHost && localDockerContainer && SQL_SAFE_ENV_NAME_RE.test(localDockerContainer)) {
    hasLocalHost = true;
  }

  // 1) 仅当未显式指定非环回远端主机且独立路径参数均为安全测试库文件时才按本地文件豁免
  if (!hasRemoteHost && localDbFiles.length > 0 && localDbFiles.every((f) => SQL_SAFE_ENV_NAME_RE.test(getFileBasename(f)))) {
    return true;
  }

  if (hasRemoteHost || !hasLocalHost) return false;

  // 2) 纯 DROP DATABASE 测试库时，允许经维护库（如 -d postgres / master）执行删除目标测试库
  if (!hasNonDropDbDestructiveStmt && dropDbNames.length > 0) {
    const nonMaintDbs = candidateDbNames.filter((name) => !SQL_MAINTENANCE_DBS.has(String(name || '').toLowerCase()));
    if (nonMaintDbs.every((name) => SQL_SAFE_ENV_NAME_RE.test(name))) {
      return true;
    }
  }

  // 3) 其他本地主机破坏性语句，合并命令行库名与 DROP DATABASE 目标库名并逐一校验
  candidateDbNames.push(...dropDbNames);
  if (candidateDbNames.length > 0) {
    return candidateDbNames.every((name) => SQL_SAFE_ENV_NAME_RE.test(name));
  }

  return false;
}

function isSqlSafeLocalEnvExempt(cmd) {
  const sqlChunks = collectSqlInspectChunks(cmd);
  const opts = { localDockerContainer: cmd.localDockerContainer || '' };
  if (!SQL_CLIENT_PROGRAMS.has(cmd.program) && Array.isArray(cmd.pipelineSqlTargets) && cmd.pipelineSqlTargets.length > 0) {
    return cmd.pipelineSqlTargets.every((target) =>
      isSingleSqlTargetSafeLocalEnv(target.program, target.args, sqlChunks, opts)
    );
  }
  return isSingleSqlTargetSafeLocalEnv(cmd.program, cmd.args || [], sqlChunks, opts);
}

function checkSqlRule(cmd) {
  if (SQL_NON_EXEC_PROGRAMS.has(cmd.program)) return null;
  const hasSqlClientInPipe = Array.isArray(cmd.pipelinePrograms) &&
    cmd.pipelinePrograms.some((p) => SQL_CLIENT_PROGRAMS.has(p));
  if (SQL_PRINT_ONLY_PROGRAMS.has(cmd.program) && !hasSqlClientInPipe) {
    return null;
  }
  if (!/\b(?:drop|truncate|delete)\b/i.test(cmd.text)) {
    return null;
  }

  const chunks = collectSqlInspectChunks(cmd);
  let matchedOp = '';

  for (const chunk of chunks) {
    const strippedChunk = stripSqlComments(chunk);
    const statements = splitSqlStatements(strippedChunk);
    for (const stmt of statements) {
      if (/\bDROP\s+(?:TEMPORARY\s+)?TABLE\b/i.test(stmt)) {
        matchedOp = 'DROP TABLE';
        break;
      }
      if (/\bDROP\s+DATABASE\b/i.test(stmt)) {
        matchedOp = 'DROP DATABASE';
        break;
      }
      if (
        /\bTRUNCATE\s+TABLE\b/i.test(stmt) ||
        (cmd.program !== 'truncate' && /\bTRUNCATE\s+(?!-)[A-Za-z_`"\[]/i.test(stmt))
      ) {
        matchedOp = 'TRUNCATE';
        break;
      }
      const delMatch = /\bDELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE)\s+)*FROM\s+[`"\[\]A-Za-z0-9_.-]+([\s\S]*)$/i.exec(stmt);
      if (delMatch) {
        const tail = delMatch[1] || '';
        if (!/\bWHERE\b/i.test(tail)) {
          matchedOp = 'DELETE FROM (无 WHERE 条件)';
          break;
        }
      }
    }
    if (matchedOp) break;
  }

  if (!matchedOp) return null;
  if (isSqlSafeLocalEnvExempt(cmd)) return null;

  return {
    rule: 'safety_fence_sql',
    defaultAction: 'deny',
    summary: `检测到破坏性 SQL 操作：${matchedOp}`,
    reason: `【天工安全围栏·SQL 保护】已拦截破坏性 SQL（${matchedOp}）。仅本地（localhost/127.0.0.1/::1 或 .db/.sqlite）且库名或文件名含 test/dev/local/scratch/fixture 时豁免；如确需执行，请在消息中加入 #allow-danger 单次放行。`
  };
}

// ============================================================================
// 规则 4：GIT 危险操作 (safety_fence_git)
// ============================================================================

function parseGitSubcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (tok === '-C' || tok === '-c') {
      i += 1;
      continue;
    }
    if (tok.startsWith('-C') || tok.startsWith('-c')) continue;
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    return { subCmd: tok.toLowerCase(), subArgs: args.slice(i + 1) };
  }
  return { subCmd: '', subArgs: [] };
}

function collectFlagsBeforeDoubleDash(subArgs, valueFlags) {
  const flags = [];
  for (let i = 0; i < subArgs.length; i += 1) {
    const tok = subArgs[i];
    if (!tok) continue;
    if (tok === '--') break;
    if (valueFlags && valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') {
      flags.push(tok);
    }
  }
  return flags;
}

function checkGitRule(cmd) {
  if (cmd.program !== 'git') return null;
  const { subCmd, subArgs } = parseGitSubcommand(cmd.args);
  if (!subCmd) return null;

  if (subCmd === 'push') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_PUSH_VALUE_FLAGS);
    const hasLease = flags.some((f) => {
      const lower = f.toLowerCase();
      return lower === '--force-with-lease' || lower.startsWith('--force-with-lease=');
    });
    if (hasLease) return null;
    const hasForce = flags.some((f) => {
      const lower = f.toLowerCase();
      return lower === '--force' || (!lower.startsWith('--') && /^-[a-z]*f[a-z]*$/.test(lower));
    });
    if (hasForce) {
      return {
        rule: 'safety_fence_git',
        defaultAction: 'force_ask',
        summary: 'git push 强制推送 (--force/-f)',
        reason: '【天工安全围栏·危险 Git 确认】检测到 `git push --force / -f`（建议使用 `--force-with-lease`），将覆盖远端历史提交，请确认是否继续执行。'
      };
    }
    return null;
  }

  if (subCmd === 'reset') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, null);
    if (flags.some((f) => f.toLowerCase() === '--hard')) {
      return {
        rule: 'safety_fence_git',
        defaultAction: 'force_ask',
        summary: 'git reset --hard 丢弃未提交改动',
        reason: '【天工安全围栏·危险 Git 确认】检测到 `git reset --hard`，将永久丢弃工作区与暂存区未提交改动，请确认是否继续执行。'
      };
    }
    return null;
  }

  if (subCmd === 'clean') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_CLEAN_VALUE_FLAGS);
    const hasForce = flags.some((f) => {
      const lower = f.toLowerCase();
      return lower === '--force' || lower.startsWith('--force=') || (!lower.startsWith('--') && /^-[a-z]*f[a-z]*$/.test(lower));
    });
    if (hasForce) {
      return {
        rule: 'safety_fence_git',
        defaultAction: 'force_ask',
        summary: 'git clean 强制清理未跟踪文件',
        reason: '【天工安全围栏·危险 Git 确认】检测到 `git clean` 强制删除未跟踪文件/目录，删除后无法从 Git 历史找回，请确认是否继续执行。'
      };
    }
    return null;
  }

  if (subCmd === 'branch') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_BRANCH_VALUE_FLAGS);
    const hasDelete = flags.some((f) => f.toLowerCase() === '--delete' || (!f.startsWith('--') && /^-[a-zA-Z]*d[a-zA-Z]*$/.test(f)));
    const hasForce = flags.some((f) => f.toLowerCase() === '--force' || (!f.startsWith('--') && /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f)));
    const hasForceDelete = flags.some((f) => !f.startsWith('--') && /^-[a-zA-Z]*D[a-zA-Z]*$/.test(f)) || (hasDelete && hasForce);
    if (hasForceDelete) {
      return {
        rule: 'safety_fence_git',
        defaultAction: 'force_ask',
        summary: 'git branch -D 强制删除分支',
        reason: '【天工安全围栏·危险 Git 确认】检测到 `git branch -D` 强制删除分支（含未合并提交），请确认是否继续执行。'
      };
    }
  }

  return null;
}

// ============================================================================
// 汇总裁决、限流与审计记录
// ============================================================================

/**
 * 事件日志里的命令摘要：先脱敏（命令原文可能带口令或令牌）再合并空白、截断
 */
function summarizeCommandTarget(rawCmd, maxLen = MAX_TARGET_SUMMARY_CHARS) {
  const singleLine = redactCredentialText(String(rawCmd || '')).replace(/\s+/g, ' ').trim();
  if (!singleLine) return '(empty)';
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 3))}...`;
}

function clampForceAskLimit(rawVal) {
  if (rawVal === null || rawVal === undefined || typeof rawVal === 'boolean') return 1;
  if (typeof rawVal === 'string' && rawVal.trim() === '') return 1;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(3, Math.floor(n)));
}

function findHighestPriorityHit(norm, pathCtx) {
  if (norm.invalidEncodedCommand) {
    return {
      rule: 'safety_fence_fs',
      defaultAction: 'deny',
      summary: `无效或超长 PowerShell EncodedCommand（${norm.invalidReason || '无法解码'}）`,
      reason: `【天工安全围栏·解码保护】已拦截无法安全解码的 PowerShell -EncodedCommand（${norm.invalidReason || '格式无效或超过 64KB'}）。请改为明文命令；如确需执行，请在消息中加入 #allow-danger 单次放行。`
    };
  }

  for (const cmd of norm.commands) {
    const fsHit = checkFsRule(cmd, pathCtx);
    if (fsHit) return fsHit;
  }

  const hygieneCache = new Map();
  for (const cmd of norm.commands) {
    const secHit = checkSecRule(cmd, pathCtx, hygieneCache);
    if (secHit) return secHit;
  }

  for (const cmd of norm.commands) {
    const sqlHit = checkSqlRule(cmd);
    if (sqlHit) return sqlHit;
  }

  for (const cmd of norm.commands) {
    const gitHit = checkGitRule(cmd);
    if (gitHit) return gitHit;
  }

  return null;
}

/**
 * 评估 run_command 是否触发事中安全围栏（全链路 Fail-Open，未命中返回 null）
 * @param {object} payload
 * @param {object} args
 * @param {object} ctx
 * @returns {{ decision: 'deny' | 'force_ask', reason: string } | null}
 */
export function evaluateSafetyFence(payload, args, ctx) {
  try {
    const settings = ctx?.settings;
    if (
      settings?.enabled === false ||
      settings?.modules?.quotaGuard?.enabled === false ||
      settings?.modules?.quotaGuard?.safetyFence?.enabled === false
    ) {
      return null;
    }

    const rawCmd = extractCommandText(args);
    if (!rawCmd || !rawCmd.trim()) return null;

    const norm = normalizeCommand(rawCmd);
    const pathCtx = resolvePathContext(payload, args);
    const hit = findHighestPriorityHit(norm, pathCtx);
    if (!hit) return null;
    hit.reason = redactCredentialText(hit.reason);
    hit.summary = redactCredentialText(hit.summary);

    const dataDir = ctx?.dataDir;
    const now = Number.isFinite(Number(ctx?.now)) ? Number(ctx.now) : Date.now();
    const conversationId = String(payload?.conversationId || '').trim();
    const lastUserInput = String(payload?.lastUserInput || '');
    const targetSummary = summarizeCommandTarget(rawCmd);

    if (hasEscapeHatch(lastUserInput, '#allow-danger')) {
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: hit.rule,
        action: 'allow',
        conversationId,
        target: targetSummary,
        reason: `命中 #allow-danger 逃生口单次放行：${hit.summary}`
      }, { dataDir });
      return null;
    }

    if (hit.defaultAction === 'deny') {
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: hit.rule,
        action: 'deny',
        conversationId,
        target: targetSummary,
        reason: hit.summary
      }, { dataDir });
      return { decision: 'deny', reason: hit.reason };
    }

    const maxForceAsk = clampForceAskLimit(settings?.modules?.quotaGuard?.safetyFence?.maxForceAskPerTurn);
    const convScope = conversationId || 'anon';
    const turnHash = createHash('sha256').update(lastUserInput).digest('hex').slice(0, 16);
    const turnKey = `${convScope}::safetyFenceForceAsk::${turnHash}`;

    let exceeded = false;
    let prevCount = 0;
    if (maxForceAsk <= 0) {
      exceeded = true;
    } else {
      updateStateKey(turnKey, (existing) => {
        prevCount = Math.max(0, Math.floor(Number(existing?.count || 0)));
        if (prevCount >= maxForceAsk) {
          exceeded = true;
          return null;
        }
        exceeded = false;
        return { count: prevCount + 1 };
      }, { dataDir, now });
    }

    if (exceeded) {
      const denyReason = `${hit.reason}\n当前轮次危险 Git 确认次数已达上限（${maxForceAsk} 次），已自动降级拦截；如确需继续执行，请在用户消息中加入 #allow-danger 单次放行。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: hit.rule,
        action: 'deny',
        conversationId,
        target: targetSummary,
        reason: `${hit.summary}（本轮 force_ask 超限，降级 deny）`
      }, { dataDir });
      return { decision: 'deny', reason: denyReason };
    }

    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: hit.rule,
      action: 'force_ask',
      conversationId,
      target: targetSummary,
      reason: hit.summary
    }, { dataDir });
    return { decision: 'force_ask', reason: hit.reason };
  } catch {
    return null;
  }
}
