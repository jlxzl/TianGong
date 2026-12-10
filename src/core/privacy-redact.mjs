/**
 * 天工（TianGong）敏感信息识别与通用隐私脱敏模块
 * 零第三方运行时依赖，供仓库卫生静态扫描与诊断包导出共用同一套凭据、会话 URI、Bidi 与个人路径规则
 */

export const PLACEHOLDER_USERNAMES = new Set([
  '<user>', '<username>', '<name>', 'user', 'username', 'alice', 'bob',
  'example', 'yourname', 'runner', 'vscode', 'admin', 'test', 'xxx', 'dev', 'foo', 'bar'
]);

export const SECRET_PLACEHOLDER_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX|00000000)/i;
export const ADJACENT_PREFIX_PLACEHOLDER_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)[_-]$/i;
export const ADJACENT_SUFFIX_PLACEHOLDER_RE = /^[_-](?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)/i;

export const SECRET_PATTERNS = [
  {
    label: 'GitHub Token',
    re: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g
  },
  {
    label: 'GitHub Fine-Grained PAT',
    re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{30,}(?![A-Za-z0-9_])/g
  },
  {
    label: 'Google API Key',
    re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35,}(?![A-Za-z0-9_-])/g
  },
  {
    label: 'API Secret Key (sk-)',
    re: /(?<![A-Za-z0-9_-])sk-(?:proj-)?[A-Za-z0-9]{24,}(?![A-Za-z0-9_-])/g
  },
  {
    label: 'Private Key Block',
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    allowLinePlaceholder: true
  }
];

export const CONVERSATION_URI_RE = /conversation:\/\/[0-9a-f-]{8,}/gi;
export const CONVERSATION_REGEX_LITERAL_RE = /new\s+RegExp\b|\/[^/\r\n]*conversation:\\\//i;
export const CONVERSATION_FIXTURE_LINE_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX|00000000-0000|11111111-1111|aaaaaaaa-aaaa|12345678-1234)/i;

export const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

export const WIN_USER_PATH_RE = /(?<![A-Za-z0-9_])([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)(<[^>\s]+>|\$\{[^}\s]+\}|\{[^}\s]+\}|[^\s\\\/"'`:;,)}\]>]+)(?:(?:\\\\|\\|\/)[^\s"'`<>)}\]]*)?)/gi;
export const POSIX_USER_PATH_RE = /(^|[\s"'`(=,:;\[\]{}<>|]|file:\/\/)(\/(?:Users|home)\/(<[^>\s]+>|\$\{[^}\s]+\}|\{[^}\s]+\}|[^\s\\\/"'`:;,)}\]>]+)(?:\/[^\s"'`<>)}\]]*)?)/g;

const LINE_PLACEHOLDER_RE = /(?:\b(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)\b|00000000)/i;
const PEM_BLOCK_RE = /-----BEGIN ((?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY)-----(?:(?!(?:-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----))[\s\S])*?-----END \1-----/g;
const INDEX_EXTRA_SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_-])sk-(?:ant|svcacct|proj)-[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g
];
const WIN_USERS_PREFIX_RE = /^[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)/i;
const POSIX_USERS_PREFIX_RE = /^\/(?:Users|home)\//;
const FORBIDDEN_CLONE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_REDACT_DEPTH = 12;

/**
 * 脱敏展示明文密钥 token（保留前后少量字符定位，私钥头保持原样供审计提示使用）
 */
export function maskSecretToken(raw) {
  const s = String(raw || '');
  if (s.startsWith('-----BEGIN')) return s;
  if (s.length <= 12) return `${s.slice(0, 4)}***`;
  return `${s.slice(0, 6)}***${s.slice(-4)}`;
}

/**
 * 判断路径中的用户名段是否为示例/模板占位符
 */
export function isPlaceholderUsername(rawName) {
  const clean = String(rawName || '').trim();
  if (!clean) return true;
  if (PLACEHOLDER_USERNAMES.has(clean.toLowerCase())) return true;
  if (/^<[^>]+>$/.test(clean) || /^\{[^}]+\}$/.test(clean) || /^\$\{[^}]+\}$/.test(clean)) return true;
  if (/^%[^%]+%$/.test(clean) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) return true;
  if (/^x{3,}$/i.test(clean)) return true;
  return false;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePathSuffix(rest) {
  if (!rest) return '';
  const unified = rest.replace(/\\+/g, '/');
  return unified.startsWith('/') ? unified : `/${unified}`;
}

function redactLineSecrets(line) {
  let out = line;
  for (const spec of SECRET_PATTERNS) {
    const re = new RegExp(spec.re.source, spec.re.flags);
    if (spec.allowLinePlaceholder) {
      if (LINE_PLACEHOLDER_RE.test(out)) continue;
      out = out.replace(re, '<REDACTED_PRIVATE_KEY>');
      continue;
    }
    out = out.replace(re, (token, ...args) => {
      const offset = args[args.length - 2];
      const sourceStr = args[args.length - 1];
      const before = sourceStr.slice(Math.max(0, offset - 20), offset);
      const after = sourceStr.slice(offset + token.length, offset + token.length + 20);
      const isPlaceholder =
        SECRET_PLACEHOLDER_RE.test(token) ||
        ADJACENT_PREFIX_PLACEHOLDER_RE.test(before) ||
        ADJACENT_SUFFIX_PLACEHOLDER_RE.test(after);
      if (isPlaceholder) return token;
      return maskSecretToken(token);
    });
  }
  return out;
}

const CONVERSATION_PLACEHOLDER_ID_RE = /^(?:00000000-0000|11111111-1111|aaaaaaaa-aaaa|12345678-1234)/i;

function redactLineConversationUris(line) {
  if (CONVERSATION_REGEX_LITERAL_RE.test(line)) {
    return line;
  }
  const re = new RegExp(CONVERSATION_URI_RE.source, CONVERSATION_URI_RE.flags);
  return line.replace(re, (uri, offset, sourceStr) => {
    const idPart = uri.slice('conversation://'.length);
    if (/^([0-9a-f-])\1+$/i.test(idPart) || CONVERSATION_PLACEHOLDER_ID_RE.test(idPart)) {
      return uri;
    }
    const before = sourceStr.slice(Math.max(0, offset - 20), offset);
    if (/(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)\s*$/i.test(before)) {
      return uri;
    }
    return 'conversation://<redacted>';
  });
}

function redactLinePersonalPaths(line, lowerCurrentUser, currentUserDriveRe) {
  const winRe = new RegExp(WIN_USER_PATH_RE.source, WIN_USER_PATH_RE.flags);
  let out = line.replace(winRe, (fullMatch, _capturedFull, userName) => {
    const isCurrent = Boolean(lowerCurrentUser && String(userName || '').toLowerCase() === lowerCurrentUser);
    if (!isCurrent && isPlaceholderUsername(userName)) return fullMatch;
    const prefixMatch = WIN_USERS_PREFIX_RE.exec(fullMatch);
    const tailIdx = (prefixMatch ? prefixMatch[0].length : 0) + String(userName || '').length;
    const rest = fullMatch.slice(tailIdx);
    return `<USER_HOME>${normalizePathSuffix(rest)}`;
  });

  const posixRe = new RegExp(POSIX_USER_PATH_RE.source, POSIX_USER_PATH_RE.flags);
  out = out.replace(posixRe, (fullMatch, prefix, fullPath, userName, offset, sourceStr) => {
    const slashPos = offset + prefix.length;
    const prefixBeforeSlash = sourceStr.slice(0, slashPos);
    if (/(?:^|[\s"'`(=,:;\[\]{}<>|]|file:\/\/\/?)[A-Za-z]:$/i.test(prefixBeforeSlash)) {
      return fullMatch;
    }
    const isCurrent = Boolean(lowerCurrentUser && String(userName || '').toLowerCase() === lowerCurrentUser);
    if (!isCurrent && isPlaceholderUsername(userName)) return fullMatch;
    const prefixMatch = POSIX_USERS_PREFIX_RE.exec(fullPath);
    const tailIdx = (prefixMatch ? prefixMatch[0].length : 0) + String(userName || '').length;
    const rest = fullPath.slice(tailIdx);
    return `${prefix}<USER_HOME>${normalizePathSuffix(rest)}`;
  });

  if (currentUserDriveRe) {
    currentUserDriveRe.lastIndex = 0;
    out = out.replace(currentUserDriveRe, (_fullMatch, _drivePrefix, rest) => {
      return `<USER_HOME>${normalizePathSuffix(rest || '')}`;
    });
  }

  return out;
}

/**
 * 对任意文本执行隐私脱敏：移除 Bidi 控制字符、脱敏明文凭据/私钥块、替换真实 conversation URI 与个人绝对路径
 */
export function redactSensitiveText(text, { currentUserName = '' } = {}) {
  try {
    if (text === null || text === undefined) return '';
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return '';

    const cleanCurrentUser = String(currentUserName || '').trim();
    const lowerCurrentUser = cleanCurrentUser.toLowerCase();
    const currentUserDriveRe = (
      cleanCurrentUser.length >= 2 && !isPlaceholderUsername(cleanCurrentUser)
    )
      ? new RegExp(
          `(?<![A-Za-z0-9_])([A-Za-z]:(?:\\\\\\\\|\\\\|\\/))${escapeRegExp(cleanCurrentUser)}((?:(?:\\\\\\\\|\\\\|\\/)[^\\s"'\`<>)}\\]\\r\\n]*)?)(?=$|[\\s\\\\\\/"'\`:;,)}\\]>])`,
          'gi'
        )
      : null;

    // 1. 先移除 Unicode Bidi 隐藏控制符，避免干扰后续匹配
    let working = raw.replace(new RegExp(BIDI_CONTROL_RE.source, BIDI_CONTROL_RE.flags), '');

    // 2. 多行完整 PEM 私钥块优先整体脱敏（跳过占位符示例块）
    working = working.replace(new RegExp(PEM_BLOCK_RE.source, PEM_BLOCK_RE.flags), (block) => {
      const firstLine = block.split(/\r?\n/, 1)[0] || '';
      if (LINE_PLACEHOLDER_RE.test(firstLine)) return block;
      return '<REDACTED_PRIVATE_KEY>';
    });

    // 3. 逐行保留原始换行符并执行凭据、会话 URI 与个人路径脱敏
    const segments = working.split(/(\r?\n)/);
    for (let i = 0; i < segments.length; i += 2) {
      let line = segments[i];
      if (!line) continue;
      line = redactLineSecrets(line);
      line = redactLineConversationUris(line);
      line = redactLinePersonalPaths(line, lowerCurrentUser, currentUserDriveRe);
      segments[i] = line;
    }

    return segments.join('');
  } catch {
    return typeof text === 'string' ? text : '';
  }
}

/**
 * 深度克隆并递归脱敏对象/数组中的全部字符串值（防循环引用、最大深度 12，绝不修改入参）
 */
export function redactSensitiveObject(value, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};

  function walk(node, depth, ancestors) {
    if (typeof node === 'string') {
      return redactSensitiveText(node, safeOpts);
    }
    if (
      node === null ||
      node === undefined ||
      typeof node !== 'object'
    ) {
      return node;
    }

    if (node instanceof Date) {
      return new Date(node.getTime());
    }
    if (node instanceof RegExp) {
      return new RegExp(node.source, node.flags);
    }

    if (ancestors.has(node)) {
      return '[Circular]';
    }
    if (depth >= MAX_REDACT_DEPTH) {
      return '[MaxDepth]';
    }

    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        const outArr = new Array(node.length);
        for (let i = 0; i < node.length; i += 1) {
          outArr[i] = walk(node[i], depth + 1, ancestors);
        }
        return outArr;
      }

      if (node instanceof Set) {
        const outSet = new Set();
        for (const item of node) {
          outSet.add(walk(item, depth + 1, ancestors));
        }
        return outSet;
      }

      if (node instanceof Map) {
        const outMap = new Map();
        for (const [k, v] of node.entries()) {
          const nextKey = typeof k === 'string' ? redactSensitiveText(k, safeOpts) : k;
          outMap.set(nextKey, walk(v, depth + 1, ancestors));
        }
        return outMap;
      }

      if (node instanceof Error) {
        const errOut = {
          name: redactSensitiveText(node.name || 'Error', safeOpts),
          message: redactSensitiveText(node.message || '', safeOpts)
        };
        if (typeof node.stack === 'string') {
          errOut.stack = redactSensitiveText(node.stack, safeOpts);
        }
        return errOut;
      }

      const outObj = {};
      for (const [key, val] of Object.entries(node)) {
        if (FORBIDDEN_CLONE_KEYS.has(key)) continue;
        outObj[key] = walk(val, depth + 1, ancestors);
      }
      return outObj;
    } finally {
      ancestors.delete(node);
    }
  }

  try {
    return walk(value, 0, new Set());
  } catch {
    return value;
  }
}

/**
 * 面向本地全文检索索引（search-fts.db）的仅凭据脱敏：
 * - 移除 Bidi 控制符与 \u0000/\u0001/\u0002 控制符；
 * - 将全部明文凭据（sk-、ghp_/github_pat_、AIza、PEM 私钥块）与 conversation:// URI 替换为 [secret]；
 * - 显式保留个人路径，供本地检索匹配（对外诊断导出时仍使用 redactSensitiveText）。
 */
export function redactIndexSecrets(text, replacement = '[secret]') {
  try {
    if (text === null || text === undefined) return '';
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return '';
    const token = typeof replacement === 'string' && replacement ? replacement : '[secret]';

    let out = raw
      .replace(new RegExp(BIDI_CONTROL_RE.source, BIDI_CONTROL_RE.flags), '')
      .replace(/[\u0000\u0001\u0002]/g, '');

    out = out.replace(new RegExp(PEM_BLOCK_RE.source, PEM_BLOCK_RE.flags), token);
    for (const spec of SECRET_PATTERNS) {
      out = out.replace(new RegExp(spec.re.source, spec.re.flags), token);
    }
    for (const extraRe of INDEX_EXTRA_SECRET_PATTERNS) {
      out = out.replace(new RegExp(extraRe.source, extraRe.flags), token);
    }
    out = out.replace(new RegExp(CONVERSATION_URI_RE.source, CONVERSATION_URI_RE.flags), token);
    return out;
  } catch {
    return typeof text === 'string' ? text : '';
  }
}
