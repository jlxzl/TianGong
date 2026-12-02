/**
 * 天工（TianGong）卡片内交互式富文本查看器、零依赖词法高亮器与结构化 JSON Tree 组件
 * - 零第三方运行时依赖，纯标准 DOM API 构建，严格禁止动态 HTML 字符串解析注入
 * - 零 emoji（含转义形式）、UTF-8 无 BOM、样式类名统一以 tg-ctx- 为前缀
 */

/* ============================================================================
 * 1. 导出类型契约与常量定义
 * ============================================================================ */

export type HighlightLang = 'shell' | 'json' | 'js' | 'plain';

export interface HighlightToken {
  kind:
    | 'plain'
    | 'keyword'
    | 'string'
    | 'number'
    | 'comment'
    | 'flag'
    | 'operator'
    | 'var'
    | 'key'
    | 'boolean';
  text: string;
}

export type RichTextMode = 'raw' | 'markdown' | 'json';

export interface RichTextViewerOptions {
  text: string;
  defaultMode?: RichTextMode;
  lang?: HighlightLang;
  renderMarkdown?: (doc: Document, text: string) => HTMLElement;
  onCopy?: (text: string, label?: string) => void;
  showFindBar?: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_JSON_BYTES = 512 * 1024;
const DEFAULT_JSON_MAX_DEPTH = 20;
const DEFAULT_JSON_EXPAND_DEPTH = 2;
const MAX_FIND_MATCHES = 2000;
const MAX_TOKENIZE_LINE_LENGTH = 8192;
const MAX_HIGHLIGHT_TOTAL_CHARS = 200_000;

// 预编译粘性词法正则（/y 标志），消除循环内 line.slice(pos) 子串切片分配
const RE_SHELL_VAR = /\$(?:[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?|[0-9?@*$!#-])/y;
const RE_SHELL_FD_REDIR = /[0-9]+(?:>&[0-9]+|>>|>|<)/y;
const RE_SHELL_OP = /(?:&&|\|\||>>|<<|>&|<&|[|;><&=])/y;
const RE_SHELL_FLAG = /--?[A-Za-z_][A-Za-z0-9_-]*/y;
const RE_SHELL_NUM = /(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)(?=[\s),;:|&\]}=]|$)/y;
const RE_SHELL_WORD = /[A-Za-z_][A-Za-z0-9_-]*/y;
const RE_JSON_NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?=$|[\s,\]}:])/y;
const RE_JSON_WORD = /[A-Za-z_][A-Za-z0-9_]*/y;
const RE_JS_NUM = /(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?n?)/y;
const RE_JS_ID = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const RE_JS_OP = /(?:=>|===|!==|\.\.\.|\?\?|\?\.|==|!=|<=|>=|&&|\|\||\+\+|--|\*\*|[+\-*/%=!<>&|^~?:;,.(){}\[\]])/y;

const BLOCK_TAG_SET = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'TD',
  'TH',
  'THEAD',
  'TR',
  'UL'
]);

const SKIP_FIND_TAG_SET = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);

const SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'in',
  'do',
  'done',
  'while',
  'until',
  'case',
  'esac',
  'select',
  'function',
  'return',
  'export',
  'local',
  'readonly',
  'declare',
  'unset',
  'shift',
  'exit',
  'break',
  'continue',
  'cd',
  'source',
  'eval',
  'exec',
  'param',
  'begin',
  'process',
  'end',
  'try',
  'catch',
  'finally',
  'throw',
  'switch',
  'foreach',
  'set-location',
  'select-object',
  'where-object',
  'foreach-object',
  'sort-object',
  'group-object',
  'get-childitem',
  'get-content',
  'set-content',
  'test-path',
  'join-path',
  'new-item',
  'remove-item',
  'copy-item',
  'move-item',
  'invoke-webrequest',
  'invoke-restmethod',
  'write-host',
  'write-output'
]);

const JS_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'do',
  'switch',
  'case',
  'default',
  'break',
  'continue',
  'try',
  'catch',
  'finally',
  'throw',
  'new',
  'delete',
  'typeof',
  'instanceof',
  'in',
  'of',
  'void',
  'yield',
  'await',
  'async',
  'class',
  'extends',
  'implements',
  'interface',
  'type',
  'enum',
  'namespace',
  'module',
  'import',
  'export',
  'from',
  'as',
  'public',
  'private',
  'protected',
  'readonly',
  'static',
  'abstract',
  'declare',
  'satisfies',
  'keyof',
  'infer',
  'this',
  'super',
  'null',
  'undefined',
  'NaN',
  'Infinity'
]);

const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/* ============================================================================
 * 2. 通用纯 DOM 工具与匹配辅助函数
 * ============================================================================ */

interface TextMatchRange {
  from: number;
  to: number;
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function clearEl(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createSvgIcon(
  doc: Document,
  shapes: ReadonlyArray<{ tag: string; attrs: Record<string, string> }>
): HTMLSpanElement {
  const wrap = createEl(doc, 'span', 'tg-ctx-icon');
  wrap.setAttribute('aria-hidden', 'true');
  const svg =
    typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, 'svg')
      : doc.createElement('svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  for (const s of shapes) {
    const child =
      typeof doc.createElementNS === 'function'
        ? doc.createElementNS(SVG_NS, s.tag)
        : doc.createElement(s.tag);
    for (const [k, v] of Object.entries(s.attrs)) {
      child.setAttribute(k, v);
    }
    svg.appendChild(child);
  }
  wrap.appendChild(svg);
  return wrap;
}

function createCopyIcon(doc: Document): HTMLSpanElement {
  return createSvgIcon(doc, [
    { tag: 'rect', attrs: { x: '5.5', y: '5.5', width: '8', height: '8', rx: '1.2' } },
    { tag: 'path', attrs: { d: 'M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2' } }
  ]);
}

function createChevronIcon(doc: Document): HTMLSpanElement {
  return createSvgIcon(doc, [{ tag: 'polyline', attrs: { points: '4 6 8 10 12 6' } }]);
}

function safeScrollIntoView(el: HTMLElement | undefined): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch {
    try {
      el.scrollIntoView();
    } catch {
      // 忽略最小 Mock 或受限容器异常
    }
  }
}

function markButtonCopied(btn?: HTMLButtonElement): void {
  if (!btn) return;
  btn.classList.add('is-copied');
  const timer = setTimeout(() => {
    btn.classList.remove('is-copied');
  }, 1200);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    const t = timer as { unref?: () => void };
    if (typeof t.unref === 'function') t.unref();
  }
}

function triggerCopy(
  text: string,
  label: string,
  onCopy?: (text: string, label: string) => void,
  btn?: HTMLButtonElement
): void {
  if (typeof onCopy === 'function') {
    onCopy(text, label);
    markButtonCopied(btn);
    return;
  }
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav || !nav.clipboard || typeof nav.clipboard.writeText !== 'function') {
    return;
  }
  void nav.clipboard
    .writeText(text)
    .then(() => {
      markButtonCopied(btn);
    })
    .catch(() => {});
}

function normalizeFindQuery(query: string | undefined): string {
  if (typeof query !== 'string') return '';
  return query.trim().length === 0 ? '' : query;
}

function findMatchRanges(
  haystack: string,
  query: string,
  maxMatches = MAX_FIND_MATCHES
): TextMatchRange[] {
  const needle = normalizeFindQuery(query);
  if (!needle || !haystack || maxMatches <= 0) return [];
  const lowerHay = haystack.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const ranges: TextMatchRange[] = [];
  let pos = 0;
  while (pos <= lowerHay.length - lowerNeedle.length && ranges.length < maxMatches) {
    const at = lowerHay.indexOf(lowerNeedle, pos);
    if (at === -1) break;
    ranges.push({ from: at, to: at + lowerNeedle.length });
    pos = at + lowerNeedle.length;
  }
  return ranges;
}

function createFindMark(doc: Document, text: string, findIdx?: number, isCurrent = false): HTMLElement {
  const mark = createEl(doc, 'mark', isCurrent ? 'tg-ctx-find-mark is-current' : 'tg-ctx-find-mark', text);
  if (findIdx !== undefined) {
    mark.setAttribute('data-tg-find-idx', String(findIdx));
  }
  return mark;
}

function appendMarkedText(
  doc: Document,
  parent: HTMLElement,
  text: string,
  query: string,
  budget?: { remaining: number }
): number {
  const limit = budget ? Math.min(MAX_FIND_MATCHES, Math.max(0, budget.remaining)) : MAX_FIND_MATCHES;
  const ranges = findMatchRanges(text, query, limit);
  if (ranges.length === 0) {
    parent.appendChild(doc.createTextNode(text));
    return 0;
  }
  if (budget) {
    budget.remaining = Math.max(0, budget.remaining - ranges.length);
  }
  let cursor = 0;
  for (const r of ranges) {
    if (r.from > cursor) {
      parent.appendChild(doc.createTextNode(text.slice(cursor, r.from)));
    }
    parent.appendChild(createFindMark(doc, text.slice(r.from, r.to)));
    cursor = r.to;
  }
  if (cursor < text.length) {
    parent.appendChild(doc.createTextNode(text.slice(cursor)));
  }
  return ranges.length;
}

/* ============================================================================
 * 3. 零依赖词法高亮器（shell / json / js / plain）
 * ============================================================================ */

function matchSticky(re: RegExp, str: string, pos: number): string | null {
  re.lastIndex = pos;
  const m = re.exec(str);
  return m ? m[0] : null;
}

function pushToken(tokens: HighlightToken[], kind: HighlightToken['kind'], text: string): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    tokens.push({ kind, text });
  }
}

function scanQuoted(
  line: string,
  start: number,
  quote: '"' | "'" | '`',
  allowBackslashEscape: boolean,
  allowBacktickEscape: boolean
): number {
  const len = line.length;
  let pos = start + 1;
  while (pos < len) {
    const ch = line[pos];
    if (allowBackslashEscape && ch === '\\' && pos + 1 < len) {
      pos += 2;
      continue;
    }
    if (allowBacktickEscape && ch === '`' && pos + 1 < len && (line[pos + 1] === '"' || line[pos + 1] === '`')) {
      pos += 2;
      continue;
    }
    if (ch === quote) {
      return pos + 1;
    }
    pos += 1;
  }
  return len;
}

function tokenizeShellLine(line: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const len = line.length;
  let pos = 0;

  while (pos < len) {
    const ch = line[pos];

    // 空白字符
    if (/\s/.test(ch)) {
      let end = pos + 1;
      while (end < len && /\s/.test(line[end])) end += 1;
      pushToken(tokens, 'plain', line.slice(pos, end));
      pos = end;
      continue;
    }

    // 注释：仅在行首或空白/分隔符之后生效，避免误伤路径或 URL 片段
    if (ch === '#' && (pos === 0 || /[\s;|&({[]/.test(line[pos - 1]))) {
      pushToken(tokens, 'comment', line.slice(pos));
      break;
    }

    // 单引号与双引号字符串
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(line, pos, ch, ch === '"', ch === '"');
      pushToken(tokens, 'string', line.slice(pos, end));
      pos = end;
      continue;
    }

    // 变量：$VAR / ${VAR} / $env:X / 特殊参数
    if (ch === '$') {
      if (line[pos + 1] === '{') {
        const closeIdx = line.indexOf('}', pos + 2);
        const end = closeIdx !== -1 ? closeIdx + 1 : len;
        pushToken(tokens, 'var', line.slice(pos, end));
        pos = end;
        continue;
      }
      const varHit = matchSticky(RE_SHELL_VAR, line, pos);
      if (varHit) {
        pushToken(tokens, 'var', varHit);
        pos += varHit.length;
        continue;
      }
      pushToken(tokens, 'operator', '$');
      pos += 1;
      continue;
    }

    // 重定向操作符：2>&1 / 2>> / 2> / 1>> / 1>
    if ((pos === 0 || /[\s;|&(]/.test(line[pos - 1])) && /[0-9]/.test(ch)) {
      const fdRedir = matchSticky(RE_SHELL_FD_REDIR, line, pos);
      if (fdRedir) {
        pushToken(tokens, 'operator', fdRedir);
        pos += fdRedir.length;
        continue;
      }
    }

    // 管道与逻辑/重定向操作符
    const opHit = matchSticky(RE_SHELL_OP, line, pos);
    if (opHit) {
      pushToken(tokens, 'operator', opHit);
      pos += opHit.length;
      continue;
    }

    // 标志参数：--flag / -x / -First，以及参数分隔符 --
    if (ch === '-' && (pos === 0 || /[\s=;|&({[]/.test(line[pos - 1]))) {
      if (line[pos + 1] === '-' && (pos + 2 === len || /[\s;|&)]/.test(line[pos + 2]))) {
        pushToken(tokens, 'operator', '--');
        pos += 2;
        continue;
      }
      const flagHit = matchSticky(RE_SHELL_FLAG, line, pos);
      if (flagHit) {
        pushToken(tokens, 'flag', flagHit);
        pos += flagHit.length;
        continue;
      }
    }

    // 独立数字字面量
    if (/[0-9]/.test(ch) && (pos === 0 || /[\s=,:(\[{|;&]/.test(line[pos - 1]))) {
      const numHit = matchSticky(RE_SHELL_NUM, line, pos);
      if (numHit) {
        pushToken(tokens, 'number', numHit);
        pos += numHit.length;
        continue;
      }
    }

    // 标识符与关键字（排除路径片段如 foo/in 或 a.cd）
    if (/[A-Za-z_]/.test(ch)) {
      const word = matchSticky(RE_SHELL_WORD, line, pos);
      if (word) {
        const prev = pos > 0 ? line[pos - 1] : '';
        const isBoundary = pos === 0 || /[\s;|&({}=]/.test(prev);
        if (isBoundary && SHELL_KEYWORDS.has(word.toLowerCase())) {
          pushToken(tokens, 'keyword', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
        pos += word.length;
        continue;
      }
    }

    // 其他字符保真保留
    pushToken(tokens, 'plain', ch);
    pos += 1;
  }

  return tokens;
}

function tokenizeJsonLine(line: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const len = line.length;
  let pos = 0;

  while (pos < len) {
    const ch = line[pos];

    if (/\s/.test(ch)) {
      let end = pos + 1;
      while (end < len && /\s/.test(line[end])) end += 1;
      pushToken(tokens, 'plain', line.slice(pos, end));
      pos = end;
      continue;
    }

    // JSON 字符串或对象键名
    if (ch === '"') {
      const end = scanQuoted(line, pos, '"', true, false);
      let lookAhead = end;
      while (lookAhead < len && /\s/.test(line[lookAhead])) lookAhead += 1;
      const isKey = lookAhead < len && line[lookAhead] === ':';
      pushToken(tokens, isKey ? 'key' : 'string', line.slice(pos, end));
      pos = end;
      continue;
    }

    // JSON 标点符号
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      pushToken(tokens, 'operator', ch);
      pos += 1;
      continue;
    }

    // JSON 数字
    if (ch === '-' || /[0-9]/.test(ch)) {
      const numHit = matchSticky(RE_JSON_NUM, line, pos);
      if (numHit) {
        pushToken(tokens, 'number', numHit);
        pos += numHit.length;
        continue;
      }
    }

    // JSON 布尔值与 null
    if (/[A-Za-z]/.test(ch)) {
      const word = matchSticky(RE_JSON_WORD, line, pos);
      if (word) {
        if (word === 'true' || word === 'false') {
          pushToken(tokens, 'boolean', word);
        } else if (word === 'null') {
          pushToken(tokens, 'keyword', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
        pos += word.length;
        continue;
      }
    }

    pushToken(tokens, 'plain', ch);
    pos += 1;
  }

  return tokens;
}

function tokenizeJsLine(line: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const len = line.length;
  let pos = 0;

  while (pos < len) {
    const ch = line[pos];

    if (/\s/.test(ch)) {
      let end = pos + 1;
      while (end < len && /\s/.test(line[end])) end += 1;
      pushToken(tokens, 'plain', line.slice(pos, end));
      pos = end;
      continue;
    }

    // 单行注释 // 与单行内块注释 /* ... */
    if (ch === '/' && line[pos + 1] === '/') {
      pushToken(tokens, 'comment', line.slice(pos));
      break;
    }
    if (ch === '/' && line[pos + 1] === '*') {
      const closeIdx = line.indexOf('*/', pos + 2);
      const end = closeIdx !== -1 ? closeIdx + 2 : len;
      pushToken(tokens, 'comment', line.slice(pos, end));
      pos = end;
      continue;
    }

    // 字符串与模板字面量
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = scanQuoted(line, pos, ch, true, false);
      pushToken(tokens, 'string', line.slice(pos, end));
      pos = end;
      continue;
    }

    // 数字字面量
    if (/[0-9]/.test(ch) && (pos === 0 || !/[A-Za-z0-9_$]/.test(line[pos - 1]))) {
      const numHit = matchSticky(RE_JS_NUM, line, pos);
      if (numHit) {
        pushToken(tokens, 'number', numHit);
        pos += numHit.length;
        continue;
      }
    }

    // 标识符、布尔值与 TS/JS 关键字
    if (/[A-Za-z_$]/.test(ch)) {
      const word = matchSticky(RE_JS_ID, line, pos);
      if (word) {
        if (word === 'true' || word === 'false') {
          pushToken(tokens, 'boolean', word);
        } else if (JS_KEYWORDS.has(word)) {
          pushToken(tokens, 'keyword', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
        pos += word.length;
        continue;
      }
    }

    // 操作符与标点
    const opHit = matchSticky(RE_JS_OP, line, pos);
    if (opHit) {
      pushToken(tokens, 'operator', opHit);
      pos += opHit.length;
      continue;
    }

    pushToken(tokens, 'plain', ch);
    pos += 1;
  }

  return tokens;
}

/**
 * 零依赖单行代码词法切分器，严格保真原文（拼接所有 token.text 恒等于 line）
 */
export function tokenizeCodeLine(line: string, lang: HighlightLang): HighlightToken[] {
  const source = typeof line === 'string' ? line : String(line ?? '');
  if (source.length === 0) return [];
  if (source.length > MAX_TOKENIZE_LINE_LENGTH) return [{ kind: 'plain', text: source }];
  if (lang === 'shell') return tokenizeShellLine(source);
  if (lang === 'json') return tokenizeJsonLine(source);
  if (lang === 'js') return tokenizeJsLine(source);
  return [{ kind: 'plain', text: source }];
}

/**
 * 纯 DOM 渲染带词法高亮的代码块，并支持叠加查找高亮 <mark class="tg-ctx-find-mark">
 */
export function renderHighlightedCode(
  doc: Document,
  code: string,
  lang: HighlightLang,
  opts?: {
    highlightQuery?: string;
    activeMatchOffset?: { value: number };
    targetActiveIdx?: number;
    maxLines?: number;
  }
): { element: HTMLElement; matchCount: number } {
  const normalized = String(code ?? '').replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  const maxLines =
    typeof opts?.maxLines === 'number' && Number.isFinite(opts.maxLines) && opts.maxLines > 0
      ? Math.floor(opts.maxLines)
      : 0;
  const truncated = maxLines > 0 && rawLines.length > maxLines;
  const lines = truncated ? rawLines.slice(0, maxLines) : rawLines;

  const query = normalizeFindQuery(opts?.highlightQuery);
  const offsetObj = opts?.activeMatchOffset;
  const targetActiveIdx = opts?.targetActiveIdx;

  const pre = createEl(doc, 'pre', 'tg-ctx-code-pre tg-ctx-code-highlighted');
  let matchCount = 0;
  let remainingMatchBudget = MAX_FIND_MATCHES;
  let highlightedChars = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    if (lineIdx > 0) {
      pre.appendChild(doc.createTextNode('\n'));
    }
    const lineText = lines[lineIdx];
    const lineSpan = createEl(doc, 'span', 'tg-ctx-code-line');
    let tokens: HighlightToken[];
    if (lineText.length === 0) {
      tokens = [];
    } else if (highlightedChars + lineText.length > MAX_HIGHLIGHT_TOTAL_CHARS) {
      tokens = [{ kind: 'plain', text: lineText }];
    } else {
      tokens = tokenizeCodeLine(lineText, lang);
      if (lang !== 'plain' && lineText.length <= MAX_TOKENIZE_LINE_LENGTH) {
        highlightedChars += lineText.length;
      }
    }
    const lineMatches =
      query && remainingMatchBudget > 0 ? findMatchRanges(lineText, query, remainingMatchBudget) : [];

    // 为本行每个逻辑匹配分配全局序号，兼容跨 token 连续匹配高亮
    const baseMatchGlobalIdx = offsetObj ? offsetObj.value : matchCount;
    if (offsetObj) {
      offsetObj.value += lineMatches.length;
    }
    matchCount += lineMatches.length;
    remainingMatchBudget = Math.max(0, remainingMatchBudget - lineMatches.length);

    let tokCursor = 0;
    let rangeIdx = 0;

    for (const token of tokens) {
      const tokStart = tokCursor;
      const tokEnd = tokStart + token.text.length;
      tokCursor = tokEnd;

      const tokSpan = createEl(doc, 'span', `tg-ctx-tok-${token.kind}`);
      while (rangeIdx < lineMatches.length && lineMatches[rangeIdx].to <= tokStart) {
        rangeIdx += 1;
      }

      if (rangeIdx >= lineMatches.length || lineMatches[rangeIdx].from >= tokEnd) {
        tokSpan.textContent = token.text;
        lineSpan.appendChild(tokSpan);
        continue;
      }

      let piecePos = tokStart;
      let scanIdx = rangeIdx;
      while (scanIdx < lineMatches.length && lineMatches[scanIdx].from < tokEnd) {
        const m = lineMatches[scanIdx];
        const segFrom = Math.max(piecePos, m.from);
        const segTo = Math.min(tokEnd, m.to);
        if (segFrom > piecePos) {
          tokSpan.appendChild(doc.createTextNode(lineText.slice(piecePos, segFrom)));
        }
        if (segTo > segFrom) {
          const globalIdx = baseMatchGlobalIdx + scanIdx;
          const isCurrent = targetActiveIdx !== undefined && globalIdx === targetActiveIdx;
          tokSpan.appendChild(
            createFindMark(doc, lineText.slice(segFrom, segTo), globalIdx, isCurrent)
          );
        }
        piecePos = segTo;
        if (m.to <= tokEnd) {
          scanIdx += 1;
        } else {
          // 跨 token 匹配在此 token 末尾尚未结束，保留该 range 供下一 token 续接
          break;
        }
      }
      rangeIdx = scanIdx;
      if (piecePos < tokEnd) {
        tokSpan.appendChild(doc.createTextNode(lineText.slice(piecePos, tokEnd)));
      }
      lineSpan.appendChild(tokSpan);
    }

    pre.appendChild(lineSpan);
  }

  if (truncated) {
    pre.appendChild(
      createEl(
        doc,
        'div',
        'tg-ctx-code-truncated',
        `已截断：仅显示前 ${maxLines} / 共 ${rawLines.length} 行`
      )
    );
  }

  return { element: pre, matchCount };
}

/* ============================================================================
 * 4. 结构化 JSON 安全解析与可折叠 JSON Tree 查看器
 * ============================================================================ */

function getUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

/**
 * 安全解析结构化 JSON（仅接受对象/数组，超 512KB 返回失败，防原型污染）
 */
export function tryParseStructuredJson(text: string): { ok: true; value: unknown } | { ok: false } {
  if (typeof text !== 'string') return { ok: false };
  if (text.length > MAX_JSON_BYTES) return { ok: false };
  if (text.length > MAX_JSON_BYTES / 4 && getUtf8ByteLength(text) > MAX_JSON_BYTES) {
    return { ok: false };
  }
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return { ok: false };
  }
  try {
    const parsed = JSON.parse(trimmed, (key, val) => {
      if (DANGEROUS_JSON_KEYS.has(key)) return undefined;
      return val;
    });
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  }
}

function formatJsonPath(parentPath: string, key: string | number, isArrayItem: boolean): string {
  if (isArrayItem) {
    return `${parentPath}[${String(key)}]`;
  }
  const keyStr = String(key);
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(keyStr)) {
    return `${parentPath}.${keyStr}`;
  }
  return `${parentPath}[${JSON.stringify(keyStr)}]`;
}

function formatJsonCopyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatPrimitiveDisplay(value: unknown): { text: string; kindClass: string } {
  if (value === null) return { text: 'null', kindClass: 'tg-ctx-json-null' };
  if (typeof value === 'string') return { text: JSON.stringify(value), kindClass: 'tg-ctx-json-string' };
  if (typeof value === 'number') return { text: String(value), kindClass: 'tg-ctx-json-number' };
  if (typeof value === 'boolean') return { text: String(value), kindClass: 'tg-ctx-json-boolean' };
  return { text: String(value), kindClass: 'tg-ctx-json-null' };
}

function getSafeObjectKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).filter((k) => !DANGEROUS_JSON_KEYS.has(k));
}

function computeSubtreeMatch(
  keyLabel: string | null,
  value: unknown,
  query: string,
  depth: number,
  maxDepth: number,
  ancestors: Set<object>
): boolean {
  if (!query) return false;
  const lowerNeedle = query.toLowerCase();
  if (keyLabel !== null && keyLabel.toLowerCase().includes(lowerNeedle)) {
    return true;
  }
  if (value === null || typeof value !== 'object') {
    const { text } = formatPrimitiveDisplay(value);
    return text.toLowerCase().includes(lowerNeedle);
  }
  if (depth >= maxDepth || ancestors.has(value)) {
    return false;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (computeSubtreeMatch(null, value[i], query, depth + 1, maxDepth, ancestors)) {
          return true;
        }
      }
      return false;
    }
    const obj = value as Record<string, unknown>;
    const keys = getSafeObjectKeys(obj);
    for (const k of keys) {
      if (computeSubtreeMatch(k, obj[k], query, depth + 1, maxDepth, ancestors)) {
        return true;
      }
    }
    return false;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * 渲染纯 DOM 可折叠结构化 JSON 树，支持复制 JSONPath、复制值与关键词自动展开高亮
 */
export function renderJsonTree(
  doc: Document,
  value: unknown,
  opts?: {
    onCopy?: (text: string, label: string) => void;
    maxDepth?: number;
    defaultExpandDepth?: number;
    query?: string;
  }
): HTMLElement {
  const maxDepth =
    typeof opts?.maxDepth === 'number' && Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0
      ? Math.floor(opts.maxDepth)
      : DEFAULT_JSON_MAX_DEPTH;
  const defaultExpandDepth =
    typeof opts?.defaultExpandDepth === 'number' && Number.isFinite(opts.defaultExpandDepth)
      ? Math.floor(opts.defaultExpandDepth)
      : DEFAULT_JSON_EXPAND_DEPTH;
  const query = normalizeFindQuery(opts?.query);
  const lowerQuery = query.toLowerCase();

  const treeRoot = createEl(doc, 'div', 'tg-ctx-json-tree');
  treeRoot.setAttribute('role', 'tree');
  const findBudget = { remaining: MAX_FIND_MATCHES };

  const createCopyButtons = (nodePath: string, nodeValue: unknown): HTMLElement => {
    const actions = createEl(doc, 'span', 'tg-ctx-json-actions');
    actions.setAttribute('data-tg-no-find', '1');

    const pathBtn = createEl(doc, 'button', 'tg-ctx-json-btn tg-ctx-json-copy-path', '复制路径');
    pathBtn.type = 'button';
    pathBtn.title = `复制路径: ${nodePath}`;
    pathBtn.setAttribute('aria-label', `复制路径 ${nodePath}`);
    pathBtn.setAttribute('data-path', nodePath);
    pathBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      triggerCopy(nodePath, '路径', opts?.onCopy, pathBtn);
    });

    const valBtn = createEl(doc, 'button', 'tg-ctx-json-btn tg-ctx-json-copy-val', '复制值');
    valBtn.type = 'button';
    valBtn.title = '复制当前节点值';
    valBtn.setAttribute('aria-label', `复制值 ${nodePath}`);
    valBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      triggerCopy(formatJsonCopyValue(nodeValue), '值', opts?.onCopy, valBtn);
    });

    actions.appendChild(pathBtn);
    actions.appendChild(valBtn);
    return actions;
  };

  const renderNode = (
    keyLabel: string | null,
    nodeValue: unknown,
    nodePath: string,
    depth: number,
    ancestors: Set<object>,
    isArrayIndex = false
  ): HTMLElement => {
    const pathAncestors = new Set<object>(ancestors);
    const isContainer = nodeValue !== null && typeof nodeValue === 'object';
    const isArray = Array.isArray(nodeValue);
    const isCyclic = isContainer && pathAncestors.has(nodeValue as object);
    const isDepthLimited = isContainer && !isCyclic && depth >= maxDepth;

    const childCount = isContainer
      ? isArray
        ? (nodeValue as unknown[]).length
        : getSafeObjectKeys(nodeValue as Record<string, unknown>).length
      : 0;
    const canExpand = isContainer && !isCyclic && !isDepthLimited && childCount > 0;

    const branchHasMatch = query
      ? computeSubtreeMatch(
          isArrayIndex ? null : keyLabel,
          nodeValue,
          query,
          depth,
          maxDepth,
          new Set<object>(pathAncestors)
        )
      : false;

    let expanded = canExpand && (depth < defaultExpandDepth || branchHasMatch);

    const nodeEl = createEl(
      doc,
      'div',
      `tg-ctx-json-node${canExpand && !expanded ? ' is-collapsed' : ''}`
    );
    nodeEl.setAttribute('role', 'treeitem');
    nodeEl.setAttribute('data-path', nodePath);
    nodeEl.setAttribute('data-depth', String(depth));

    const rowEl = createEl(doc, 'div', 'tg-ctx-json-row');
    let toggleBtn: HTMLButtonElement | null = null;

    if (canExpand) {
      toggleBtn = createEl(doc, 'button', 'tg-ctx-json-toggle');
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggleBtn.setAttribute('aria-label', expanded ? '收起节点' : '展开节点');
      const caret = createChevronIcon(doc);
      caret.classList.add('tg-ctx-json-caret');
      toggleBtn.appendChild(caret);
      rowEl.appendChild(toggleBtn);
    } else {
      rowEl.appendChild(createEl(doc, 'span', 'tg-ctx-json-spacer'));
    }

    // 键名渲染（根节点显示 $，对象键或数组下标显示对应名）
    const displayKey = keyLabel !== null ? keyLabel : depth === 0 ? '$' : '';
    if (displayKey) {
      const keyHit = Boolean(
        query && !isArrayIndex && keyLabel !== null && keyLabel.toLowerCase().includes(lowerQuery)
      );
      const keySpan = createEl(doc, 'span', `tg-ctx-json-key${keyHit ? ' is-match' : ''}`);
      if (isArrayIndex) {
        keySpan.setAttribute('data-tg-no-find', '1');
      }
      if (keyHit) {
        appendMarkedText(doc, keySpan, displayKey, query, findBudget);
      } else {
        keySpan.textContent = displayKey;
      }
      rowEl.appendChild(keySpan);
      rowEl.appendChild(createEl(doc, 'span', 'tg-ctx-json-colon', ': '));
    }

    // 节点摘要或原始值
    if (isContainer) {
      let summaryText = isArray ? `[${childCount} 项]` : `{${childCount} 键}`;
      if (isCyclic) {
        summaryText = `${summaryText} [循环引用]`;
      } else if (isDepthLimited) {
        summaryText = `${summaryText} [已达最大深度 ${maxDepth}]`;
      }
      const summaryCls = isCyclic || isDepthLimited ? 'tg-ctx-json-summary tg-ctx-json-depth-limit' : 'tg-ctx-json-summary';
      const summarySpan = createEl(doc, 'span', summaryCls, summaryText);
      summarySpan.setAttribute('data-tg-no-find', '1');
      rowEl.appendChild(summarySpan);
    } else {
      const { text: valDisplay, kindClass } = formatPrimitiveDisplay(nodeValue);
      const valHit = Boolean(query && valDisplay.toLowerCase().includes(lowerQuery));
      const valSpan = createEl(
        doc,
        'span',
        `tg-ctx-json-val ${kindClass}${valHit ? ' is-match' : ''}`
      );
      if (valHit) {
        appendMarkedText(doc, valSpan, valDisplay, query, findBudget);
      } else {
        valSpan.textContent = valDisplay;
      }
      rowEl.appendChild(valSpan);
    }

    rowEl.appendChild(createCopyButtons(nodePath, nodeValue));
    nodeEl.appendChild(rowEl);

    if (canExpand && toggleBtn) {
      const childrenEl = createEl(doc, 'div', 'tg-ctx-json-children');
      childrenEl.setAttribute('role', 'group');
      let renderedChildren = false;

      const ensureChildrenRendered = () => {
        if (renderedChildren) return;
        renderedChildren = true;
        const childAncestors = new Set<object>(pathAncestors);
        childAncestors.add(nodeValue as object);
        if (isArray) {
          const arr = nodeValue as unknown[];
          for (let i = 0; i < arr.length; i++) {
            const childPath = formatJsonPath(nodePath, i, true);
            childrenEl.appendChild(renderNode(`[${i}]`, arr[i], childPath, depth + 1, childAncestors, true));
          }
        } else {
          const obj = nodeValue as Record<string, unknown>;
          const keys = getSafeObjectKeys(obj);
          for (const k of keys) {
            const childPath = formatJsonPath(nodePath, k, false);
            childrenEl.appendChild(renderNode(k, obj[k], childPath, depth + 1, childAncestors, false));
          }
        }
      };

      const applyExpandedState = (nextExpanded: boolean) => {
        expanded = nextExpanded;
        toggleBtn!.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        toggleBtn!.setAttribute('aria-label', expanded ? '收起节点' : '展开节点');
        nodeEl.classList.toggle('is-collapsed', !expanded);
        if (expanded) {
          ensureChildrenRendered();
          childrenEl.removeAttribute('hidden');
          childrenEl.hidden = false;
        } else {
          childrenEl.setAttribute('hidden', '');
          childrenEl.hidden = true;
        }
      };

      applyExpandedState(expanded);
      toggleBtn.addEventListener('click', () => {
        applyExpandedState(!expanded);
      });
      nodeEl.appendChild(childrenEl);
    }

    return nodeEl;
  };

  treeRoot.appendChild(renderNode(null, value, '$', 0, new Set<object>()));
  return treeRoot;
}

/* ============================================================================
 * 5. 纯 DOM 文本查找高亮与导航控制器（复用至 Markdown / JSON / Raw 视图）
 * ============================================================================ */

interface CollectedTextSegment {
  node: Node;
  parent: HTMLElement;
  text: string;
  start: number;
  end: number;
  isVirtualLeaf?: boolean;
}

function shouldSkipFindNode(el: HTMLElement): boolean {
  if (SKIP_FIND_TAG_SET.has(el.tagName)) return true;
  return el.getAttribute('data-tg-no-find') === '1';
}

function collectInlineTextRuns(root: HTMLElement): CollectedTextSegment[][] {
  const runs: CollectedTextSegment[][] = [];
  let currentRun: CollectedTextSegment[] = [];
  let runOffset = 0;

  const flushRun = () => {
    if (currentRun.length > 0) {
      runs.push(currentRun);
      currentRun = [];
      runOffset = 0;
    }
  };

  const walk = (node: Node, parentEl: HTMLElement | null) => {
    if (node.nodeType === 3 && parentEl) {
      const text = node.textContent ?? '';
      if (text.length > 0) {
        currentRun.push({
          node,
          parent: parentEl,
          text,
          start: runOffset,
          end: runOffset + text.length
        });
        runOffset += text.length;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (shouldSkipFindNode(el)) return;
    const isBlock = el !== root && BLOCK_TAG_SET.has(el.tagName);
    if (isBlock) flushRun();
    const children = [...el.childNodes];
    if (children.length === 0) {
      // 兼容最小 Mock DOM：部分模拟实现仅将 textContent 存放在元素内部字段而不生成 Text 子节点
      const directText = el.textContent ?? '';
      if (directText.length > 0) {
        currentRun.push({
          node: el,
          parent: el,
          text: directText,
          start: runOffset,
          end: runOffset + directText.length,
          isVirtualLeaf: true
        });
        runOffset += directText.length;
      }
    } else {
      for (const child of children) {
        walk(child, el);
      }
    }
    if (isBlock) flushRun();
  };

  walk(root, root);
  flushRun();
  return runs;
}

function appendSplitMatchNodes(
  doc: Document,
  parent: HTMLElement,
  seg: CollectedTextSegment,
  combined: string,
  ranges: TextMatchRange[],
  nextGlobalIdx: number
): void {
  let cursor = seg.start;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.to <= seg.start || r.from >= seg.end) continue;
    const localStart = Math.max(cursor, r.from);
    const localEnd = Math.min(seg.end, r.to);
    if (localStart > cursor) {
      parent.appendChild(doc.createTextNode(combined.slice(cursor, localStart)));
    }
    if (localEnd > localStart) {
      parent.appendChild(
        createFindMark(doc, combined.slice(localStart, localEnd), nextGlobalIdx + i)
      );
    }
    cursor = localEnd;
  }
  if (cursor < seg.end) {
    parent.appendChild(doc.createTextNode(combined.slice(cursor, seg.end)));
  }
}

function applyDomFindMarks(doc: Document, root: HTMLElement, query: string): number {
  const needle = normalizeFindQuery(query);
  if (!needle) return 0;

  const runs = collectInlineTextRuns(root);
  let nextGlobalIdx = 0;

  for (const run of runs) {
    if (nextGlobalIdx >= MAX_FIND_MATCHES) break;
    const combined = run.map((s) => s.text).join('');
    const ranges = findMatchRanges(combined, needle, MAX_FIND_MATCHES - nextGlobalIdx);
    if (ranges.length === 0) continue;

    // 按父节点分组批量重建，仅拆分命中的文本节点并保留全部原有兄弟元素实例
    const segsByParent = new Map<HTMLElement, CollectedTextSegment[]>();
    for (const seg of run) {
      const hasOverlap = ranges.some((r) => r.from < seg.end && r.to > seg.start);
      if (!hasOverlap) continue;
      let list = segsByParent.get(seg.parent);
      if (!list) {
        list = [];
        segsByParent.set(seg.parent, list);
      }
      list.push(seg);
    }

    for (const [parent, affectedSegs] of segsByParent.entries()) {
      const virtualLeaf = affectedSegs.find((s) => s.isVirtualLeaf);
      if (virtualLeaf) {
        parent.textContent = '';
        appendSplitMatchNodes(doc, parent, virtualLeaf, combined, ranges, nextGlobalIdx);
        continue;
      }
      const segMap = new Map<Node, CollectedTextSegment>();
      for (const s of affectedSegs) segMap.set(s.node, s);
      const oldChildren = [...parent.childNodes];
      clearEl(parent);

      for (const child of oldChildren) {
        const seg = segMap.get(child);
        if (!seg) {
          parent.appendChild(child);
          continue;
        }
        appendSplitMatchNodes(doc, parent, seg, combined, ranges, nextGlobalIdx);
      }
    }

    nextGlobalIdx += ranges.length;
  }

  return nextGlobalIdx;
}

function collectMatchGroups(root: HTMLElement): HTMLElement[][] {
  const marks = [...root.querySelectorAll('mark.tg-ctx-find-mark')] as HTMLElement[];
  const groups: HTMLElement[][] = [];
  const keyedGroups = new Map<string, HTMLElement[]>();

  for (const mark of marks) {
    const gid = mark.getAttribute('data-tg-find-idx');
    if (gid !== null && gid !== '') {
      let grp = keyedGroups.get(gid);
      if (!grp) {
        grp = [];
        keyedGroups.set(gid, grp);
        groups.push(grp);
      }
      grp.push(mark);
    } else {
      groups.push([mark]);
    }
  }
  return groups;
}

/* ============================================================================
 * 6. 卡片内交互式富文本查看器（Raw / Markdown / JSON Tree + 内置查找）
 * ============================================================================ */

function resolveInitialMode(
  requested: RichTextMode | undefined,
  hasMarkdown: boolean,
  hasJson: boolean
): RichTextMode {
  if (requested === 'json' && hasJson) return 'json';
  if (requested === 'markdown' && hasMarkdown) return 'markdown';
  if (requested === 'raw') return 'raw';
  if (hasJson) return 'json';
  if (hasMarkdown) return 'markdown';
  return 'raw';
}

/**
 * 构建卡片内交互式富文本查看器，支持模式切换、实时关键词查找跳转与一键复制原文
 */
export function createRichTextViewer(doc: Document, opts: RichTextViewerOptions): HTMLElement {
  const sourceText = typeof opts.text === 'string' ? opts.text : String(opts.text ?? '');
  const parsedJson = tryParseStructuredJson(sourceText);
  const hasJson = parsedJson.ok;
  const hasMarkdown = typeof opts.renderMarkdown === 'function';
  const rawLang: HighlightLang = opts.lang ?? (hasJson ? 'json' : 'plain');
  const showFindBar = opts.showFindBar !== false;

  let activeMode = resolveInitialMode(opts.defaultMode, hasMarkdown, hasJson);
  let findQuery = '';
  let currentMatchIdx = 0;
  let matchGroups: HTMLElement[][] = [];

  const root = createEl(doc, 'div', 'tg-ctx-rich-viewer');

  // 顶栏：模式切换胶囊 + 复制原文按钮
  const toolbar = createEl(doc, 'div', 'tg-ctx-rich-toolbar');
  const modeSeg = createEl(doc, 'div', 'tg-ctx-seg');
  modeSeg.setAttribute('role', 'tablist');
  modeSeg.setAttribute('aria-label', '内容显示模式');

  const modeDefs: Array<{ mode: RichTextMode; label: string }> = [{ mode: 'raw', label: 'Raw' }];
  if (hasMarkdown) modeDefs.push({ mode: 'markdown', label: 'Markdown' });
  if (hasJson) modeDefs.push({ mode: 'json', label: 'JSON' });

  const modeButtons = new Map<RichTextMode, HTMLButtonElement>();
  for (const def of modeDefs) {
    const btn = createEl(doc, 'button', 'tg-ctx-seg-btn', def.label);
    btn.type = 'button';
    btn.setAttribute('data-mode', def.mode);
    btn.addEventListener('click', () => {
      if (activeMode === def.mode) return;
      activeMode = def.mode;
      currentMatchIdx = 0;
      syncModeButtons();
      renderBody(true);
    });
    modeSeg.appendChild(btn);
    modeButtons.set(def.mode, btn);
  }
  toolbar.appendChild(modeSeg);

  const rightTools = createEl(doc, 'div', 'tg-ctx-rich-actions');
  const copyBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-rich-copy');
  copyBtn.type = 'button';
  copyBtn.title = '复制原文';
  copyBtn.setAttribute('aria-label', '复制原文');
  copyBtn.appendChild(createCopyIcon(doc));
  copyBtn.appendChild(doc.createTextNode('复制'));
  copyBtn.addEventListener('click', () => {
    triggerCopy(sourceText, '原文', opts.onCopy, copyBtn);
  });
  rightTools.appendChild(copyBtn);
  toolbar.appendChild(rightTools);
  root.appendChild(toolbar);

  // 内置查找栏
  let findInput: HTMLInputElement | null = null;
  let findCountEl: HTMLSpanElement | null = null;
  let prevBtn: HTMLButtonElement | null = null;
  let nextBtn: HTMLButtonElement | null = null;

  if (showFindBar) {
    const findBar = createEl(doc, 'div', 'tg-ctx-find-bar');
    findInput = createEl(doc, 'input', 'tg-ctx-input tg-ctx-find-input');
    findInput.type = 'text';
    findInput.placeholder = '查找关键词...';
    findInput.setAttribute('aria-label', '查找内容');

    findCountEl = createEl(doc, 'span', 'tg-ctx-find-count', '');
    prevBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-find-prev', 'Prev');
    prevBtn.type = 'button';
    prevBtn.title = '上一个匹配 (Shift+Enter)';
    prevBtn.setAttribute('aria-label', '上一个匹配');
    prevBtn.disabled = true;

    nextBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-find-next', 'Next');
    nextBtn.type = 'button';
    nextBtn.title = '下一个匹配 (Enter)';
    nextBtn.setAttribute('aria-label', '下一个匹配');
    nextBtn.disabled = true;

    findBar.appendChild(findInput);
    findBar.appendChild(findCountEl);
    findBar.appendChild(prevBtn);
    findBar.appendChild(nextBtn);
    root.appendChild(findBar);
  }

  const bodyHost = createEl(doc, 'div', 'tg-ctx-rich-body');
  root.appendChild(bodyHost);

  const syncModeButtons = () => {
    for (const [m, btn] of modeButtons.entries()) {
      const isActive = m === activeMode;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }
  };

  const syncFindState = (shouldScroll: boolean) => {
    const count = matchGroups.length;
    if (count > 0) {
      if (currentMatchIdx < 0 || currentMatchIdx >= count) {
        currentMatchIdx = 0;
      }
    } else {
      currentMatchIdx = 0;
    }

    for (let i = 0; i < count; i++) {
      const isCurrent = i === currentMatchIdx;
      for (const mark of matchGroups[i]) {
        mark.classList.toggle('is-current', isCurrent);
      }
    }

    if (findCountEl) {
      const activeQuery = normalizeFindQuery(findQuery);
      findCountEl.textContent = activeQuery
        ? `当前第 ${count > 0 ? currentMatchIdx + 1 : 0} / 共 ${count} 处`
        : '';
    }
    if (prevBtn) prevBtn.disabled = count === 0;
    if (nextBtn) nextBtn.disabled = count === 0;

    if (shouldScroll && count > 0) {
      safeScrollIntoView(matchGroups[currentMatchIdx][0]);
    }
  };

  const stepFind = (delta: number) => {
    const count = matchGroups.length;
    if (count === 0) return;
    currentMatchIdx = (currentMatchIdx + delta + count) % count;
    syncFindState(true);
  };

  const renderBody = (shouldScroll = false) => {
    clearEl(bodyHost);
    const activeQuery = normalizeFindQuery(findQuery);

    if (activeMode === 'json' && parsedJson.ok) {
      const jsonWrap = createEl(doc, 'div', 'tg-ctx-rich-json-wrap');
      jsonWrap.appendChild(
        renderJsonTree(doc, parsedJson.value, {
          onCopy: opts.onCopy,
          query: activeQuery
        })
      );
      bodyHost.appendChild(jsonWrap);
    } else if (activeMode === 'markdown' && typeof opts.renderMarkdown === 'function') {
      const mdWrap = createEl(doc, 'div', 'tg-ctx-rich-md-wrap');
      const mdNode = opts.renderMarkdown(doc, sourceText);
      if (activeQuery) {
        applyDomFindMarks(doc, mdNode, activeQuery);
      }
      mdWrap.appendChild(mdNode);
      bodyHost.appendChild(mdWrap);
    } else {
      const rawWrap = createEl(doc, 'div', 'tg-ctx-rich-raw-wrap');
      const { element } = renderHighlightedCode(doc, sourceText, rawLang, {
        highlightQuery: activeQuery,
        targetActiveIdx: activeQuery ? currentMatchIdx : undefined
      });
      rawWrap.appendChild(element);
      bodyHost.appendChild(rawWrap);
    }

    matchGroups = activeQuery ? collectMatchGroups(bodyHost) : [];
    syncFindState(shouldScroll);
  };

  if (findInput && prevBtn && nextBtn) {
    findInput.addEventListener('input', () => {
      findQuery = findInput!.value;
      currentMatchIdx = 0;
      renderBody(true);
    });
    findInput.addEventListener('keydown', (ev) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === 'Enter') {
        ke.preventDefault?.();
        stepFind(ke.shiftKey ? -1 : 1);
      } else if (ke.key === 'Escape' && findInput!.value !== '') {
        ke.preventDefault?.();
        findInput!.value = '';
        findQuery = '';
        currentMatchIdx = 0;
        renderBody(false);
      }
    });
    prevBtn.addEventListener('click', () => stepFind(-1));
    nextBtn.addEventListener('click', () => stepFind(1));
  }

  syncModeButtons();
  renderBody(false);
  return root;
}
