/**
 * 开发服务器日志环形缓冲区与本机预览 URL 提取工具
 * - 零第三方依赖，仅使用标准 ECMAScript 能力
 * - 支持 ANSI 转义清洗、\r\n / \n 拆行、\r 进度条覆盖、超长截断与环形淘汰
 */

const MAX_LINE_LENGTH = 4096;
const TRUNCATE_SUFFIX = '…[truncated]';
const DEFAULT_MAX_LINES = 1000;

const ANSI_OSC_REGEX = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const ANSI_CSI_REGEX = /[\u001B\u009B][[\]()#;?]*(?:(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-PR-TZcf-nq-uy=><~])/g;
const ANSI_SINGLE_REGEX = /\u001B(?:[@-Z\\-_]|[()#][A-Za-z0-9])/g;

const LOCAL_URL_REGEX = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})(\/[^\s'"<>]*)?/gi;

/**
 * 清洗文本中的 ANSI 控制与配色转义序列
 */
export function stripAnsi(text) {
  const raw = String(text ?? '');
  if (!raw.includes('\u001B') && !raw.includes('\u009B')) {
    return raw;
  }
  return raw
    .replace(ANSI_OSC_REGEX, '')
    .replace(ANSI_CSI_REGEX, '')
    .replace(ANSI_SINGLE_REGEX, '');
}

/**
 * 从日志行中提取本机预览 URL，并将 0.0.0.0 / [::] 归一化为 localhost
 */
export function extractLocalUrl(line) {
  const clean = stripAnsi(line);
  if (!clean) return null;
  LOCAL_URL_REGEX.lastIndex = 0;
  for (const match of clean.matchAll(LOCAL_URL_REGEX)) {
    const port = Number.parseInt(match[1], 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    let url = match[0];
    if (match[2]) {
      // 剥离路径末尾误带入的常见成对标点（不影响根路径 /）
      const trimmed = url.replace(/[.,;!?\])]+$/, '');
      if (trimmed.length >= url.indexOf(':') + 2) {
        url = trimmed;
      }
    }
    url = url.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=:)/i, '$1localhost');
    return { url, port };
  }
  return null;
}

function truncateLine(text) {
  if (text.length <= MAX_LINE_LENGTH) return text;
  return `${text.slice(0, MAX_LINE_LENGTH)}${TRUNCATE_SUFFIX}`;
}

function resolveCarriageReturn(segment) {
  if (!segment.includes('\r')) return segment;
  const parts = segment.split('\r');
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].length > 0) return parts[i];
  }
  return '';
}

/**
 * 创建开发服务器单实例日志环形缓冲区
 * 注：sinceSeq 为起始游标（返回 seq >= sinceSeq 的条目），与 stats()/getLogs() 返回的 nextSeq 严格衔接
 */
export function createLogBuffer(maxLines = DEFAULT_MAX_LINES) {
  let limit = Number.isFinite(Number(maxLines)) && Number(maxLines) >= 1
    ? Math.floor(Number(maxLines))
    : DEFAULT_MAX_LINES;

  const entries = [];
  const crActiveSeq = new Map();
  let nextSeq = 1;
  let stderrCount = 0;
  let lastErrorLine = '';

  function appendEntry(stream, text) {
    const cleanText = truncateLine(text);
    const entry = {
      seq: nextSeq++,
      ts: Date.now(),
      stream,
      text: cleanText
    };
    entries.push(entry);
    if (entries.length > limit) {
      entries.splice(0, entries.length - limit);
    }
    if (stream === 'stderr') {
      stderrCount += 1;
      if (cleanText.trim().length > 0) {
        lastErrorLine = cleanText;
      }
    }
    return entry;
  }

  function push(stream, chunkText) {
    const normalizedStream = stream === 'stderr' || stream === 'system' ? stream : 'stdout';
    const cleaned = stripAnsi(String(chunkText ?? ''));
    if (!cleaned) return [];

    const normalized = cleaned.replace(/\r\n/g, '\n');
    const endedWithNewline = normalized.endsWith('\n');
    const endedWithCrOnly = !endedWithNewline && normalized.endsWith('\r');
    const rawLines = normalized.split('\n');
    if (endedWithNewline) {
      rawLines.pop();
    }

    const touched = [];
    for (let i = 0; i < rawLines.length; i++) {
      const lineText = truncateLine(resolveCarriageReturn(rawLines[i]));
      const isLastSegment = i === rawLines.length - 1;
      const pendingCrSeq = i === 0 ? crActiveSeq.get(normalizedStream) : undefined;

      if (pendingCrSeq !== undefined) {
        crActiveSeq.delete(normalizedStream);
        const target = entries.find((item) => item.seq === pendingCrSeq && item.stream === normalizedStream);
        if (target) {
          target.text = lineText;
          target.ts = Date.now();
          if (normalizedStream === 'stderr' && lineText.trim().length > 0) {
            lastErrorLine = lineText;
          }
          if (isLastSegment && endedWithCrOnly) {
            crActiveSeq.set(normalizedStream, target.seq);
          }
          touched.push({ ...target });
          continue;
        }
      }

      const created = appendEntry(normalizedStream, lineText);
      if (isLastSegment && endedWithCrOnly) {
        crActiveSeq.set(normalizedStream, created.seq);
      }
      touched.push({ ...created });
    }

    return touched;
  }

  function isNumericOption(val) {
    return (
      val !== undefined &&
      val !== null &&
      val !== '' &&
      typeof val !== 'boolean' &&
      typeof val !== 'object' &&
      (typeof val !== 'string' || val.trim() !== '') &&
      Number.isFinite(Number(val))
    );
  }

  function query({ sinceSeq, tail, stream = 'all', grep } = {}) {
    let items = entries;

    if (isNumericOption(sinceSeq)) {
      const minSeq = Number(sinceSeq);
      if (minSeq > 0) {
        items = items.filter((entry) => entry.seq >= minSeq);
      }
    }

    if (stream && stream !== 'all') {
      items = items.filter((entry) => entry.stream === stream);
    }

    if (typeof grep === 'string' && grep.length > 0) {
      const needle = grep.toLowerCase();
      items = items.filter((entry) => entry.text.toLowerCase().includes(needle));
    }

    if (isNumericOption(tail)) {
      const count = Math.floor(Number(tail));
      if (count <= 0) return [];
      items = items.slice(-count);
    }

    return items.map((entry) => ({ ...entry }));
  }

  function setMaxLines(newMax) {
    if (!isNumericOption(newMax)) return limit;
    const parsed = Number(newMax);
    if (!Number.isInteger(parsed) || parsed < 1) return limit;
    limit = parsed;
    if (entries.length > limit) {
      entries.splice(0, entries.length - limit);
    }
    return limit;
  }

  function clear() {
    entries.length = 0;
    crActiveSeq.clear();
    stderrCount = 0;
    lastErrorLine = '';
  }

  function stats() {
    return {
      nextSeq,
      totalBuffered: entries.length,
      stderrCount,
      lastErrorLine
    };
  }

  return {
    push,
    query,
    clear,
    stats,
    setMaxLines
  };
}
