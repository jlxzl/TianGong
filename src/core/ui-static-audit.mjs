/**
 * 天工（TianGong）确定性前端静态扫描引擎
 * - 零第三方依赖，Fail-Open，仅输出高置信 file:line 硬伤线索
 * - 剥离注释与无关字符串示例后再扫描，严格保持原始 1-based 行号准确
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { isFrontendUiPath } from '../modules/quota-guard/helpers.mjs';
import { normalizePositiveInt } from './cli-contract.mjs';
import { auditDisplayText, displayFinding } from './audit-display.mjs';

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FINDINGS_PER_FILE = 12;
const DEFAULT_MAX_FORMAT_ITEMS = 8;

const CSS_ONLY_EXTS = new Set(['.css', '.scss', '.less']);
const TRANSITION_EXTS = new Set(['.css', '.scss', '.less', '.vue', '.html', '.htm', '.svelte', '.astro', '.tsx', '.jsx']);
const MARKUP_EXTS = new Set(['.html', '.htm', '.vue', '.svelte', '.astro', '.tsx', '.jsx']);
const SLOP_EXTS = new Set(['.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte', '.astro', '.tsx', '.jsx']);

export const UI_AUDIT_RULES = Object.freeze([
  Object.freeze({
    id: 'css-outline-none-no-focus-visible',
    severity: 'high',
    extensions: Object.freeze(['.css', '.vue', '.html', '.htm', '.svelte', '.astro']),
    summary: '移除焦点轮廓（outline: none/0）且文件内缺少 :focus-visible 替代样式',
    hint: '补充 :focus-visible 焦点环（如 outline: 2px solid var(--accent); outline-offset: 2px）',
    keepWhen: Object.freeze([
      '可交互元素（按钮、链接、输入、Tab）直接去掉默认焦点轮廓且未提供清晰的键盘焦点视觉指示'
    ]),
    dropWhen: Object.freeze([
      '同项目全局基础样式表已统一定义 :focus-visible 焦点环，或改用高对比 box-shadow/border 作为键盘焦点态'
    ])
  }),
  Object.freeze({
    id: 'css-transition-all',
    severity: 'medium',
    extensions: Object.freeze(['.css', '.scss', '.less', '.vue', '.html', '.htm', '.svelte', '.astro', '.tsx', '.jsx']),
    summary: '使用全属性过渡（transition: all / transition-property: all）',
    hint: '改用 transform、opacity、color 等具体轻量或合成层属性',
    keepWhen: Object.freeze([
      '生产交互组件使用 transition: all 导致隐式触发布局属性重排或意外过渡'
    ]),
    dropWhen: Object.freeze([
      '样式属于第三方依赖覆写且仅作用于极低频静态容器，改动会破坏外部动画契约'
    ])
  }),
  Object.freeze({
    id: 'html-viewport-disable-zoom',
    severity: 'high',
    extensions: Object.freeze(['.html', '.htm', '.vue', '.svelte', '.astro', '.tsx', '.jsx']),
    summary: 'viewport meta 禁用用户缩放（user-scalable=no/0 或 maximum-scale<=1）',
    hint: '移除 user-scalable=no/0 与 maximum-scale=1 限制，保留 width=device-width, initial-scale=1',
    keepWhen: Object.freeze([
      '普通 Web 页面或移动 H5/PWA 阻止用户双指缩放，违反无障碍缩放底线'
    ]),
    dropWhen: Object.freeze([
      '受控嵌入式工业大屏/全屏 Canvas 游戏外壳明确需要禁用浏览器级页面缩放并内置画布缩放手势'
    ])
  }),
  Object.freeze({
    id: 'html-icon-button-no-label',
    severity: 'high',
    extensions: Object.freeze(['.html', '.htm', '.vue', '.svelte', '.astro', '.tsx', '.jsx']),
    summary: '纯图标 <button> 缺少无障碍名称（aria-label / aria-labelledby / title）',
    hint: '为图标按钮补充有意义的 aria-label（或 title），并为装饰图标加 aria-hidden="true"',
    keepWhen: Object.freeze([
      '按钮内仅有图标/SVG 且无可见文本、sr-only 文本或 aria-label/title 属性'
    ]),
    dropWhen: Object.freeze([
      '按钮通过运行时动态属性绑定（如展开 props）或内部隐藏无障碍文本节点提供名称'
    ])
  }),
  Object.freeze({
    id: 'html-img-missing-alt',
    severity: 'medium',
    extensions: Object.freeze(['.html', '.htm', '.vue', '.svelte', '.astro', '.tsx', '.jsx']),
    summary: '<img> 标签缺少 alt 属性（含 :alt / v-bind:alt）',
    hint: '补充描述性 alt="..."，纯装饰图显式设置 alt=""',
    keepWhen: Object.freeze([
      '模板中静态 <img> 既无信息性 alt 也未显式声明装饰性 alt=""'
    ]),
    dropWhen: Object.freeze([
      '图片标签通过框架对象展开（如 {...imgProps}）由调用方统一注入 alt'
    ])
  }),
  Object.freeze({
    id: 'css-animation-no-reduced-motion',
    severity: 'medium',
    extensions: Object.freeze(['.css', '.scss', '.less']),
    summary: '定义 CSS 动画（@keyframes / animation）但缺少 prefers-reduced-motion 降级',
    hint: '补充 @media (prefers-reduced-motion: reduce) 媒体查询减弱或关闭非必要动画',
    keepWhen: Object.freeze([
      '样式表定义了显著位移、闪烁或持续循环动画，且整个应用缺少 reduced-motion 降级规则'
    ]),
    dropWhen: Object.freeze([
      '全局根样式表已统一声明 @media (prefers-reduced-motion: reduce) 覆盖全部动画时长'
    ])
  }),
  Object.freeze({
    id: 'css-modal-missing-overscroll',
    severity: 'medium',
    extensions: Object.freeze(['.css', '.scss', '.less']),
    summary: '弹层/抽屉滚动容器缺少 overscroll-behavior: contain/none 防穿透',
    hint: '在对应滚动规则块内补充 overscroll-behavior: contain',
    keepWhen: Object.freeze([
      '模态弹窗、抽屉或浮层存在独立 overflow 滚动区，滚到底可能带动背后主页面滚动'
    ]),
    dropWhen: Object.freeze([
      '该浮层本身无内部滚动条，或已由外层弹窗容器/组件库统一设置了 overscroll-behavior: contain'
    ])
  }),
  Object.freeze({
    id: 'ui-ai-slop-pattern',
    severity: 'low',
    extensions: Object.freeze(['.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte', '.astro', '.tsx', '.jsx']),
    summary: '检测到无语义 CSS 变量的紫色渐变启发式特征（疑似未校准模板风格）',
    hint: '核实是否沿用项目设计令牌（var(--*)）与克制中性色板，避免千篇一律紫渐变',
    keepWhen: Object.freeze([
      '未建立设计令牌就硬编码装饰性蓝紫渐变作为默认背景或按钮套壳'
    ]),
    dropWhen: Object.freeze([
      '项目品牌视觉规范明确采用紫色系且已记录在设计真相源（.tiangong/design-system.md 或 DESIGN.md）中'
    ])
  })
]);

const RULE_META_MAP = new Map(UI_AUDIT_RULES.map((r) => [r.id, r]));

function maskPreservingNewlines(text, start, end) {
  let out = '';
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    out += (ch === '\n' || ch === '\r') ? ch : ' ';
  }
  return out;
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  if (!Number.isFinite(offset) || offset <= 0) return 1;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/**
 * 剥离 CSS/SCSS/LESS 注释，同时可选掩码引号字符串内容；严格保留原始换行与字符偏移
 */
function stripCss(src, { allowLineComments = false, maskStrings = false } = {}) {
  const len = src.length;
  const parts = [];
  let i = 0;
  let urlDepth = 0;

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    // 块级注释 /* ... */
    if (ch === '/' && next === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      parts.push(maskPreservingNewlines(src, i, end));
      i = end;
      continue;
    }

    // SCSS/LESS 单行注释 // ...（避开 url(...) 内或 https://）
    if (allowLineComments && ch === '/' && next === '/' && urlDepth === 0 && src[i - 1] !== ':') {
      let end = i + 2;
      while (end < len && src[end] !== '\n' && src[end] !== '\r') {
        end += 1;
      }
      parts.push(maskPreservingNewlines(src, i, end));
      i = end;
      continue;
    }

    // 引号字符串 '...' / "..."
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      if (maskStrings) {
        parts.push(quote);
        parts.push(maskPreservingNewlines(src, i + 1, Math.max(i + 1, j - (src[j - 1] === quote ? 1 : 0))));
        if (src[j - 1] === quote) parts.push(quote);
      } else {
        parts.push(src.slice(i, j));
      }
      i = j;
      continue;
    }

    // 跟踪未加引号的 url(...) 区域，避免把 http:// 当作 // 注释
    if (
      urlDepth === 0 &&
      (ch === 'u' || ch === 'U') &&
      /^url\s*\(/i.test(src.slice(i, i + 8)) &&
      (i === 0 || !/[\w-]/.test(src[i - 1]))
    ) {
      const openIdx = src.indexOf('(', i);
      if (openIdx !== -1) {
        parts.push(src.slice(i, openIdx + 1));
        urlDepth = 1;
        i = openIdx + 1;
        continue;
      }
    } else if (urlDepth > 0) {
      if (ch === '(') urlDepth += 1;
      else if (ch === ')') urlDepth -= 1;
    }

    parts.push(ch);
    i += 1;
  }

  return parts.join('');
}

const REGEX_PREV_CHAR_RE = /[=([,:;!&|?{}\~^+\-*%<>]/;
const REGEX_PREV_KW_RE = /\b(?:return|case|throw|else|typeof|void|delete|await|yield|in|of|instanceof)\s*$/;
const CSS_TAG_PREFIX_RE = /(?:styled(?:\.[A-Za-z0-9_$]+|\([^)]*\))|css|createGlobalStyle|keyframes)\s*$/;

/**
 * 扫描 JS/TS/JSX/TSX：剥离 // 与 /* 注释并标注普通字符串/模板字符串区间及 CSS-in-JS 模板区间
 */
function analyzeJsxSource(src) {
  const len = src.length;
  const strippedParts = [];
  const stringRanges = []; // [start, end)（含单/双引号及非 CSS 模板字符串，用于屏蔽示例代码字符串）
  const cssTemplateRanges = []; // [start, end)（styled/css tagged template）

  let i = 0;

  function scanTemplateLiteral(startPos, isCssTagged, isNested = false) {
    let p = startPos + 1;
    const contentStart = p;
    while (p < len) {
      const c = src[p];
      if (c === '\\') {
        p += 2;
        continue;
      }
      if (c === '`') {
        if (!isNested) {
          stringRanges.push([startPos, p + 1]);
          if (isCssTagged) {
            cssTemplateRanges.push([contentStart, p]);
          }
        }
        return p + 1;
      }
      if (c === '$' && src[p + 1] === '{') {
        // 模板插值内可能有字符串或注释，递归跳过大括号配对
        p += 2;
        let depth = 1;
        while (p < len && depth > 0) {
          const ic = src[p];
          if (ic === '\\') { p += 2; continue; }
          if (ic === "'" || ic === '"') {
            p = scanQuotedString(p, ic);
            continue;
          }
          if (ic === '`') {
            p = scanTemplateLiteral(p, false, true);
            continue;
          }
          if (ic === '/' && src[p + 1] === '/') {
            const isUrlSchemeSlash = p >= 2 && src[p - 1] === ':' && /[A-Za-z0-9+.-]/.test(src[p - 2]);
            if (!isUrlSchemeSlash) {
              while (p < len && src[p] !== '\n' && src[p] !== '\r') p += 1;
              continue;
            }
          }
          if (ic === '/' && src[p + 1] === '*') {
            const cEnd = src.indexOf('*/', p + 2);
            p = cEnd === -1 ? len : cEnd + 2;
            continue;
          }
          if (ic === '{') depth += 1;
          else if (ic === '}') depth -= 1;
          p += 1;
        }
        continue;
      }
      p += 1;
    }
    if (!isNested) {
      stringRanges.push([startPos, len]);
      if (isCssTagged) {
        cssTemplateRanges.push([contentStart, len]);
      }
    }
    return len;
  }

  function scanQuotedString(startPos, quote) {
    let p = startPos + 1;
    while (p < len) {
      const c = src[p];
      if (c === '\\') {
        p += 2;
        continue;
      }
      if (c === quote || c === '\n' || c === '\r') {
        return c === quote ? p + 1 : p;
      }
      p += 1;
    }
    return len;
  }

  function looksLikeRegexStart(slashPos) {
    if (slashPos === 0) return { isRegex: true, prevCh: '' };
    // 排除 JSX 闭合标签 </tag> 与双斜杠（例如 URL 协议里的 //）
    if (src[slashPos - 1] === '<' || src[slashPos + 1] === '/') {
      return { isRegex: false, prevCh: src[slashPos - 1] };
    }
    let k = slashPos - 1;
    while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k -= 1;
    if (k < 0) return { isRegex: true, prevCh: '' };
    const prevCh = src[k];
    if (REGEX_PREV_CHAR_RE.test(prevCh)) return { isRegex: true, prevCh };
    const prefixSlice = src.slice(Math.max(0, k - 16), k + 1);
    return { isRegex: REGEX_PREV_KW_RE.test(prefixSlice), prevCh };
  }

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '/' && next === '/') {
      const isUrlSchemeSlash = i >= 2 && src[i - 1] === ':' && /[A-Za-z0-9+.-]/.test(src[i - 2]);
      if (!isUrlSchemeSlash) {
        let end = i + 2;
        while (end < len && src[end] !== '\n' && src[end] !== '\r') end += 1;
        strippedParts.push(maskPreservingNewlines(src, i, end));
        i = end;
        continue;
      }
    }

    if (ch === '/' && next === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      strippedParts.push(maskPreservingNewlines(src, i, end));
      i = end;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const end = scanQuotedString(i, ch);
      stringRanges.push([i, end]);
      strippedParts.push(src.slice(i, end));
      i = end;
      continue;
    }

    if (ch === '`') {
      const lookback = src.slice(Math.max(0, i - 48), i);
      const isCss = CSS_TAG_PREFIX_RE.test(lookback);
      const end = scanTemplateLiteral(i, isCss);
      strippedParts.push(src.slice(i, end));
      i = end;
      continue;
    }

    const regexCheck = ch === '/' ? looksLikeRegexStart(i) : null;
    if (regexCheck?.isRegex) {
      let p = i + 1;
      let inClass = false;
      let closed = false;
      while (p < len) {
        const c = src[p];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') { p += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']' && inClass) inClass = false;
        else if (c === '/' && !inClass) {
          closed = true;
          p += 1;
          break;
        }
        p += 1;
      }
      const isAfterJsxClose = regexCheck.prevCh === '>' || regexCheck.prevCh === '}';
      const candidateBody = closed ? src.slice(i, p) : '';
      const hasJsxTagInCandidate = isAfterJsxClose &&
        /<(?:\/?[A-Za-z][A-Za-z0-9_.-]*)(?=[\s/>])/.test(candidateBody);
      if (closed && !hasJsxTagInCandidate) {
        stringRanges.push([i, p]);
        strippedParts.push(src.slice(i, p));
        i = p;
        continue;
      }
    }

    strippedParts.push(ch);
    i += 1;
  }

  return {
    stripped: strippedParts.join(''),
    stringRanges,
    cssTemplateRanges
  };
}

function isOffsetInRanges(ranges, offset) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = ranges[mid];
    if (offset < start) hi = mid - 1;
    else if (offset >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * 剖析 HTML / Vue / Svelte / Astro：剥离 HTML 注释并切分 <style> 与 <script> 区域，保持偏移与行号不变
 */
function analyzeMarkupSource(src) {
  const len = src.length;
  const templateParts = [];
  const styleRegions = []; // { start, end, raw, lang }
  const scriptRegions = []; // { start, end }
  let i = 0;

  while (i < len) {
    if (src.startsWith('<!--', i)) {
      const close = src.indexOf('-->', i + 4);
      const end = close === -1 ? len : close + 3;
      templateParts.push(maskPreservingNewlines(src, i, end));
      i = end;
      continue;
    }

    if (src[i] === '<') {
      const tagMatch = src.slice(i, i + 16).match(/^<(style|script)(?=[\s/>])/i);
      if (tagMatch) {
        const tagName = tagMatch[1];
        const tagLower = tagName.toLowerCase();
        const gtPos = findTagEnd(src, i, false);
        if (gtPos !== -1) {
          const attrText = src.slice(i + 1 + tagName.length, gtPos);
          const openEnd = gtPos + 1;

          // 自闭合 <script ... /> / <style ... /> 仅掩码自身标签区间，不得向后吞并模板与后续块
          if (/\/\s*$/.test(attrText)) {
            templateParts.push(maskPreservingNewlines(src, i, openEnd));
            i = openEnd;
            continue;
          }

          const closeRe = new RegExp(`</${tagLower}\\s*>`, 'i');
          const rest = src.slice(openEnd);
          const closeMatch = closeRe.exec(rest);
          const contentEnd = closeMatch ? openEnd + closeMatch.index : len;
          const blockEnd = closeMatch ? contentEnd + closeMatch[0].length : len;

          // 保留开放与闭合标签占位的空格，确保 template 视图不包含 <style>/<script> 内部文本
          templateParts.push(maskPreservingNewlines(src, i, blockEnd));

          if (tagLower === 'style') {
            const langMatch = attrText.match(/\blang\s*=\s*["']?([a-z0-9_-]+)/i);
            styleRegions.push({
              start: openEnd,
              end: contentEnd,
              raw: src.slice(openEnd, contentEnd),
              lang: langMatch ? langMatch[1].toLowerCase() : 'css'
            });
          } else {
            scriptRegions.push({ start: openEnd, end: contentEnd });
          }
          i = blockEnd;
          continue;
        }
      }
    }

    templateParts.push(src[i]);
    i += 1;
  }

  return {
    templateOnly: templateParts.join(''),
    styleRegions,
    scriptRegions
  };
}

/**
 * 从标签起点 `<` 向后寻找配对闭合 `>`（跳过引号内与 JSX/Svelte/Astro `{...}` 表达式内的 `>`）
 */
function findTagEnd(src, ltPos, isJsx = false, allowBraceAttrs = isJsx) {
  const len = Math.min(src.length, ltPos + 4000);
  let i = ltPos + 1;
  let quote = '';
  let braceDepth = 0;

  while (i < len) {
    const ch = src[i];
    if (quote) {
      if ((isJsx || braceDepth > 0) && ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
    } else if (allowBraceAttrs && braceDepth > 0) {
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
    } else {
      if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (allowBraceAttrs && ch === '{') {
        braceDepth += 1;
      } else if (ch === '>') {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

/**
 * 解析 HTML/Vue/Svelte/Astro/JSX 标签属性，返回 { attrs: Map<string, { value, isDynamic }>, hasSpread }
 */
function parseTagAttributes(attrText, isJsx = false, allowBraceAttrs = isJsx) {
  const attrs = new Map();
  let hasSpread = false;
  const len = attrText.length;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (i >= len) break;

    if (attrText[i] === '/' && i + 1 >= len) break;
    if (attrText[i] === '/') {
      i += 1;
      continue;
    }

    // JSX / Svelte / Astro 展开属性 {...props}
    if (allowBraceAttrs && attrText[i] === '{') {
      let depth = 1;
      let j = i + 1;
      let q = '';
      while (j < len && depth > 0) {
        const c = attrText[j];
        if (q) {
          if (c === '\\') { j += 2; continue; }
          if (c === q) q = '';
        } else {
          if (c === "'" || c === '"' || c === '`') q = c;
          else if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
        }
        j += 1;
      }
      if (attrText.slice(i, j).includes('...')) {
        hasSpread = true;
      }
      i = j;
      continue;
    }

    // 读取属性名
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrText[i])) i += 1;
    const rawName = attrText.slice(nameStart, i);
    if (!rawName) {
      i += 1;
      continue;
    }

    while (i < len && /[ \t\r\n]/.test(attrText[i])) i += 1;

    let value = '';
    let isDynamic = false;
    if (attrText[i] === '=') {
      i += 1;
      while (i < len && /[ \t\r\n]/.test(attrText[i])) i += 1;
      if (i < len) {
        const vch = attrText[i];
        if (vch === '"' || vch === "'") {
          const valStart = i + 1;
          let j = valStart;
          while (j < len) {
            if (isJsx && attrText[j] === '\\') { j += 2; continue; }
            if (attrText[j] === vch) break;
            j += 1;
          }
          value = attrText.slice(valStart, j);
          i = j < len ? j + 1 : len;
        } else if (allowBraceAttrs && vch === '{') {
          isDynamic = true;
          const valStart = i + 1;
          let depth = 1;
          let j = valStart;
          let q = '';
          while (j < len && depth > 0) {
            const c = attrText[j];
            if (q) {
              if (c === '\\') { j += 2; continue; }
              if (c === q) q = '';
            } else {
              if (c === "'" || c === '"' || c === '`') q = c;
              else if (c === '{') depth += 1;
              else if (c === '}') depth -= 1;
            }
            j += 1;
          }
          value = attrText.slice(valStart, Math.max(valStart, j - 1));
          i = j;
        } else {
          const valStart = i;
          while (i < len && !/[\s>]/.test(attrText[i])) i += 1;
          value = attrText.slice(valStart, i);
        }
      }
    }

    const lower = rawName.toLowerCase();
    if (lower === 'v-bind') {
      hasSpread = true;
    }
    const cleanName = lower.startsWith('v-bind:')
      ? lower.slice(7)
      : (lower.startsWith(':') ? lower.slice(1) : lower);
    if (lower.startsWith('v-bind:') || lower.startsWith(':')) {
      isDynamic = true;
    }
    attrs.set(cleanName, { rawName: lower, value, isDynamic });
  }

  return { attrs, hasSpread };
}

function hasNonEmptyLabelAttr(parsedAttrs) {
  if (parsedAttrs.hasSpread) return true;
  for (const key of ['aria-label', 'aria-labelledby', 'title']) {
    const entry = parsedAttrs.attrs.get(key);
    if (!entry) continue;
    if (entry.isDynamic) return true;
    if (entry.value.trim().length > 0) return true;
  }
  return false;
}

/**
 * 解析 CSS/SCSS/LESS 规则块（剥离嵌套子块，保留每块直接声明及其原始字符偏移）
 */
function parseCssRuleBlocks(cssCode) {
  const blocks = [];
  const stack = [];
  const len = cssCode.length;
  let headerStart = 0;
  let i = 0;

  while (i < len) {
    const ch = cssCode[i];
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < len) {
        if (cssCode[i] === '\\') { i += 2; continue; }
        if (cssCode[i] === ch) { i += 1; break; }
        i += 1;
      }
      continue;
    }

    if (ch === '{') {
      const header = cssCode.slice(headerStart, i).trim();
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (headerStart > parent.cursor) {
          parent.directSlices.push({
            offset: parent.cursor,
            text: cssCode.slice(parent.cursor, headerStart)
          });
        }
      }
      stack.push({
        header,
        headerStart,
        directSlices: [],
        cursor: i + 1
      });
      headerStart = i + 1;
      i += 1;
      continue;
    }

    if (ch === ';') {
      headerStart = i + 1;
      i += 1;
      continue;
    }

    if (ch === '}') {
      if (stack.length > 0) {
        const frame = stack.pop();
        if (i > frame.cursor) {
          frame.directSlices.push({
            offset: frame.cursor,
            text: cssCode.slice(frame.cursor, i)
          });
        }
        const selectorAncestors = stack
          .map((s) => s.header)
          .filter((h) => h && !h.startsWith('@'));
        const fullSelector = frame.header && !frame.header.startsWith('@')
          ? [...selectorAncestors, frame.header].join(' ')
          : '';
        blocks.push({
          header: frame.header,
          fullSelector,
          directSlices: frame.directSlices
        });
        if (stack.length > 0) {
          stack[stack.length - 1].cursor = i + 1;
        }
      }
      headerStart = i + 1;
      i += 1;
      continue;
    }

    i += 1;
  }

  return blocks;
}

function makeFinding(ruleId, file, line, messageOverride, hintOverride) {
  const meta = RULE_META_MAP.get(ruleId);
  return {
    ruleId,
    severity: meta?.severity || 'medium',
    file,
    line,
    message: messageOverride || meta?.summary || ruleId,
    hint: hintOverride || meta?.hint || '',
    keepWhen: [...(meta?.keepWhen || [])],
    dropWhen: [...(meta?.dropWhen || [])]
  };
}

/**
 * 在 CSS 片段（可以是整份 CSS 文件或 HTML/Vue 中的单个 <style> 块）内运行 CSS 规则
 */
function scanCssRegion({
  rawCss,
  baseOffset,
  file,
  lineStarts,
  allowLineComments,
  enableOutlineRule,
  enableTransitionRule,
  enableAnimationRule,
  enableModalOverscrollRule,
  hasFileFocusVisible,
  findings
}) {
  const codeOnly = stripCss(rawCss, { allowLineComments, maskStrings: true });

  // 1. css-outline-none-no-focus-visible
  if (enableOutlineRule && !hasFileFocusVisible && !/:focus-visible\b/i.test(codeOnly)) {
    const outlineRe = /(?<![\w-])outline\s*:\s*(?:none|0(?:px)?)(?:\s*!important)?(?=\s*(?:;|}|$))/gi;
    let m;
    while ((m = outlineRe.exec(codeOnly)) !== null) {
      findings.push(makeFinding(
        'css-outline-none-no-focus-visible',
        file,
        offsetToLine(lineStarts, baseOffset + m.index),
        '移除了焦点轮廓（outline: none/0），但未检测到 :focus-visible 替代焦点样式',
        '补充 :focus-visible 焦点环（如 outline: 2px solid var(--accent); outline-offset: 2px），保障键盘可达性'
      ));
    }
  }

  // 2. css-transition-all
  if (enableTransitionRule) {
    const transRe = /(?<![\w-])transition(?:-property)?\s*:\s*([^;{}]*)/gi;
    let m;
    while ((m = transRe.exec(codeOnly)) !== null) {
      const val = m[1];
      if (/(?:^|[\s,])all(?![\w-])/i.test(val)) {
        findings.push(makeFinding(
          'css-transition-all',
          file,
          offsetToLine(lineStarts, baseOffset + m.index),
          '使用了全属性过渡（transition: all / transition-property: all），易触发全量布局重绘与卡顿',
          '改用具体合成层或轻量属性（如 transition: transform 0.2s ease, opacity 0.2s ease, color 0.15s ease）'
        ));
      }
    }
  }

  // 6. css-animation-no-reduced-motion（每文件最多 1 条）
  if (enableAnimationRule && !/prefers-reduced-motion/i.test(codeOnly)) {
    const kfRe = /@keyframes\b/i;
    const animRe = /(?<![\w-])animation(?:-name)?\s*:\s*(?!none\b|initial\b|inherit\b|unset\b)[^;{}]+/i;
    const kfMatch = kfRe.exec(codeOnly);
    const animMatch = animRe.exec(codeOnly);
    let firstOffset = -1;
    if (kfMatch && animMatch) {
      firstOffset = Math.min(kfMatch.index, animMatch.index);
    } else if (kfMatch) {
      firstOffset = kfMatch.index;
    } else if (animMatch) {
      firstOffset = animMatch.index;
    }
    if (firstOffset >= 0) {
      findings.push(makeFinding(
        'css-animation-no-reduced-motion',
        file,
        offsetToLine(lineStarts, baseOffset + firstOffset),
        '文件定义了 CSS 动画（@keyframes / animation），但未配置 prefers-reduced-motion 降级策略',
        '补充 @media (prefers-reduced-motion: reduce) 媒体查询，为敏感用户减弱或禁用非必要动画'
      ));
    }
  }

  // 7. css-modal-missing-overscroll
  if (enableModalOverscrollRule) {
    const MODAL_SEL_RE = /(?:^|[^a-z])(?:dialog|modal|drawer|popover|sheet)(?![a-z])|(?:Dialog|Modal|Drawer|Popover|Sheet)(?![a-z])/;
    const OVERFLOW_SCROLL_RE = /(?<![\w-])(?:overflow-y\s*:\s*(?:auto|scroll)|overflow\s*:\s*(?:(?:hidden|clip|visible|auto|scroll)\s+)?(?:auto|scroll))(?![\w-])/i;
    const OVERSCROLL_RE = /(?<![\w-])(?:overscroll-behavior-y\s*:\s*(?:contain|none)|overscroll-behavior\s*:\s*(?:(?:auto|contain|none)\s+)?(?:contain|none))(?![\w-])/i;

    const blocks = parseCssRuleBlocks(codeOnly);
    for (const block of blocks) {
      if (!block.fullSelector || !MODAL_SEL_RE.test(block.fullSelector)) continue;
      let firstOverflowOffset = -1;
      let hasOverscroll = false;
      for (const slice of block.directSlices) {
        if (OVERSCROLL_RE.test(slice.text)) {
          hasOverscroll = true;
        }
        if (firstOverflowOffset === -1) {
          const om = OVERFLOW_SCROLL_RE.exec(slice.text);
          if (om) {
            firstOverflowOffset = slice.offset + om.index;
          }
        }
      }
      if (firstOverflowOffset >= 0 && !hasOverscroll) {
        findings.push(makeFinding(
          'css-modal-missing-overscroll',
          file,
          offsetToLine(lineStarts, baseOffset + firstOverflowOffset),
          `弹层/抽屉滚动容器（${block.header || block.fullSelector}）未设置 overscroll-behavior: contain/none，易产生滚动穿透`,
          '在该滚动容器规则块内补充 overscroll-behavior: contain'
        ));
      }
    }
  }
}

const JSX_ATTR_NAME_RE = /^[A-Za-z_:][A-Za-z0-9_.:-]*$/;
const TS_TYPE_KW_RE = /^(?:extends|infer|keyof|typeof|readonly|in)$/;

function analyzeJsxAttrsSyntax(attrText) {
  const len = attrText.length;
  let i = 0;
  let hasValueOrSpread = false;
  let hasTsTypeKeyword = false;

  while (i < len) {
    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (i >= len) break;

    const ch = attrText[i];
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      let q = '';
      while (j < len && depth > 0) {
        const c = attrText[j];
        if (q) {
          if (c === '\\') { j += 2; continue; }
          if (c === q) q = '';
        } else {
          if (c === "'" || c === '"' || c === '`') q = c;
          else if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
        }
        j += 1;
      }
      if (depth !== 0 || q !== '' || !attrText.slice(i + 1, j - 1).includes('...')) {
        return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };
      }
      hasValueOrSpread = true;
      i = j;
      continue;
    }

    const nameStart = i;
    while (i < len && !/[\s=]/.test(attrText[i])) {
      if (/[,'"`|&;?+*<>/()\[\]}]/.test(attrText[i])) {
        return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };
      }
      i += 1;
    }
    const rawName = attrText.slice(nameStart, i);
    if (!rawName || !JSX_ATTR_NAME_RE.test(rawName)) {
      return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };
    }

    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (i < len && attrText[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(attrText[i])) i += 1;
      if (i >= len) return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };

      const vch = attrText[i];
      if (vch === '"' || vch === "'") {
        let j = i + 1;
        let closed = false;
        while (j < len) {
          if (attrText[j] === '\\') { j += 2; continue; }
          if (attrText[j] === vch) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (!closed) return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };
        hasValueOrSpread = true;
        i = j;
      } else if (vch === '{') {
        let depth = 1;
        let j = i + 1;
        let q = '';
        while (j < len && depth > 0) {
          const c = attrText[j];
          if (q) {
            if (c === '\\') { j += 2; continue; }
            if (c === q) q = '';
          } else {
            if (c === "'" || c === '"' || c === '`') q = c;
            else if (c === '{') depth += 1;
            else if (c === '}') depth -= 1;
          }
          j += 1;
        }
        if (depth !== 0 || q !== '') return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };
        hasValueOrSpread = true;
        i = j;
      } else {
        return { valid: false, hasValueOrSpread: false, hasTsTypeKeyword: false };
      }
    } else if (TS_TYPE_KW_RE.test(rawName)) {
      hasTsTypeKeyword = true;
    }
  }

  return { valid: true, hasValueOrSpread, hasTsTypeKeyword };
}

function isValidJsxTagPosition(src, ltPos, attrText, isSelfClosing) {
  const syntax = analyzeJsxAttrsSyntax(attrText);
  if (!syntax.valid) return false;

  let k = ltPos - 1;
  while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k -= 1;
  if (k < 0) return true;
  const prev = src[k];
  if (!/[A-Za-z0-9_$)\].]/.test(prev)) return true;

  const tail = src.slice(Math.max(0, k - 12), k + 1);
  if (/\b(?:return|await|yield|case|else|default|typeof)\s*$/.test(tail)) return true;

  // 前置为标识符/数字/右括号时：区分 JSX 行内文本后的标签 vs TS 泛型 / JS 比较式
  if (isSelfClosing) return true;
  if (syntax.hasValueOrSpread) return true;
  if (syntax.hasTsTypeKeyword) return false;

  // 仅剩非自闭合且无值/展开属性的裸标签（如 <p>文本 <button> / <button disabled>）：
  // 要求与前词有空白间隔，且同行前文存在真实 JSX 开/闭标签（排除 x > 0 与 Foo<button>）
  if (k === ltPos - 1) return false;
  const lineStart = src.lastIndexOf('\n', ltPos - 1) + 1;
  const linePrefix = src.slice(lineStart, ltPos);
  return /(?:<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s[^>\r\n]*)?>|<>)/.test(linePrefix);
}

/**
 * 检查 JSX/HTML 按钮内部是否属于纯图标无文字按钮
 */
function isIconOnlyButtonBody(body, isJsx, allowBraceAttrs = isJsx) {
  let work = body;
  // 剔除注释
  if (isJsx) {
    work = work.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, ' ');
  } else {
    work = work.replace(/<!--[\s\S]*?-->/g, ' ');
  }

  // 若含有动态插值 / 插槽，跳过以避免误报动态按钮文本
  if (!isJsx && /\{\{[\s\S]*?\}\}/.test(work)) return false;
  if (/<slot\b/i.test(work)) return false;

  let hasIcon = false;

  // 1. 自闭合 <svg /> 或双标签 <svg>...</svg>（自闭合优先且先于顶层 JSX {expr} 检测剥离，避免吞掉按钮可见文字或误判动态路径）
  work = work.replace(/<svg\b[^>]*\/\s*>|<svg\b[^>]*>[\s\S]*?<\/svg>/gi, () => {
    hasIcon = true;
    return ' ';
  });

  // 2. <img ...>（若带有非空 alt 文本，则已有无障碍名称；无 alt 或 alt="" 仍视作纯视觉图标）
  work = work.replace(/<img\b[^>]*>/gi, (tagText) => {
    const gt = findTagEnd(tagText, 0, isJsx, allowBraceAttrs);
    const attrSlice = gt > 4 ? tagText.slice(4, gt).replace(/\/\s*$/, '') : '';
    const parsed = parseTagAttributes(attrSlice, isJsx, allowBraceAttrs);
    const altEntry = parsed.attrs.get('alt');
    if (altEntry && (altEntry.isDynamic || altEntry.value.trim().length > 0)) {
      return ' [alt-text] ';
    }
    hasIcon = true;
    return ' ';
  });

  // 3. <i> 图标标签（自闭合优先，或空体/带常见图标类名）
  work = work.replace(/<i\b([^>]*)\/\s*>|<i\b([^>]*)>([\s\S]*?)<\/i>/gi, (full, selfAttrs, openAttrs, inner) => {
    const attrsText = selfAttrs ?? openAttrs ?? '';
    const innerTrim = String(inner || '').trim();
    if (selfAttrs !== undefined || !innerTrim || /\b(?:icon|fa|ri-|bi-|mdi|lucide|anticon|material|glyph)/i.test(attrsText)) {
      hasIcon = true;
      return ' ';
    }
    return full;
  });

  // 4. 空内容且带图标类名的 <span>
  work = work.replace(/<span\b([^>]*)>\s*<\/span>|<span\b([^>]*)\/\s*>/gi, (full, a1, a2) => {
    const attrsText = a1 ?? a2 ?? '';
    if (/\b(?:icon|fa-|ri-|bi-|mdi-|lucide|glyph)/i.test(attrsText)) {
      hasIcon = true;
      return ' ';
    }
    return full;
  });

  // 5. 图标组件标签：<CloseIcon />、<Icon />、<el-icon>...</el-icon>、<van-icon /> 等
  work = work.replace(
    /<(?:[A-Z][A-Za-z0-9]*Icon|Icon[A-Z][A-Za-z0-9]*|Icon|[a-z]+-icon)\b[^>]*\/\s*>|<(?:[A-Z][A-Za-z0-9]*Icon|Icon[A-Z][A-Za-z0-9]*|Icon|[a-z]+-icon)\b[^>]*>(?:\s|<[A-Za-z0-9.-]+\b[^>]*\/\s*>)*<\/(?:[A-Z][A-Za-z0-9]*Icon|Icon[A-Z][A-Za-z0-9]*|Icon|[a-z]+-icon)\s*>/g,
    () => {
      hasIcon = true;
      return ' ';
    }
  );

  // 若在标签外存在 JSX 动态子表达式 {label} / {children}，避免误报
  if (isJsx) {
    let i = 0;
    while (i < work.length) {
      const c = work[i];
      if (c === '<') {
        const end = findTagEnd(work, i, true);
        if (end !== -1) {
          i = end + 1;
          continue;
        }
      }
      if (c === '{') {
        return false;
      }
      i += 1;
    }
  }

  if (!hasIcon) return false;
  const visibleText = work.replace(/<[^>]+>/g, '').trim();
  return visibleText.length === 0;
}

/**
 * 扫描 HTML / Vue 模板 / JSX 标签规则（viewport、icon-button、img alt）及内联 style transition: all
 */
function scanMarkupTags({
  scanText,
  lineStarts,
  file,
  isJsx,
  allowBraceAttrs = isJsx,
  stringRanges,
  enableViewportRule,
  enableIconBtnRule,
  enableImgAltRule,
  enableInlineTransitionRule,
  findings
}) {
  const tagRe = isJsx
    ? /<(meta|img|button)(?=[\s/>])/g
    : /<(meta|img|button)(?=[\s/>])/gi;

  let m;
  while ((m = tagRe.exec(scanText)) !== null) {
    const ltPos = m.index;
    if (isJsx && isOffsetInRanges(stringRanges, ltPos)) continue;

    const tagLower = m[1].toLowerCase();
    const gtPos = findTagEnd(scanText, ltPos, isJsx, allowBraceAttrs);
    if (gtPos === -1) continue;

    const rawTagInner = scanText.slice(ltPos + 1 + m[1].length, gtPos);
    const isSelfClosing = /\/\s*$/.test(rawTagInner);
    const attrText = isSelfClosing ? rawTagInner.replace(/\/\s*$/, '') : rawTagInner;
    if (isJsx && !isValidJsxTagPosition(scanText, ltPos, attrText, isSelfClosing)) continue;
    const parsedAttrs = parseTagAttributes(attrText, isJsx, allowBraceAttrs);

    if (tagLower === 'meta' && enableViewportRule) {
      const nameAttr = parsedAttrs.attrs.get('name');
      const contentAttr = parsedAttrs.attrs.get('content');
      const cleanName = nameAttr ? nameAttr.value.trim().replace(/^(['"`])([\s\S]*)\1$/, '$2').trim().toLowerCase() : '';
      if (cleanName === 'viewport' && contentAttr) {
        const cVal = contentAttr.value.trim().replace(/^(['"`])([\s\S]*)\1$/, '$2');
        const disablesZoom =
          /\buser-scalable\s*=\s*(?:no|0|false)(?=\s|,|;|$)/i.test(cVal) ||
          /\bmaximum-scale\s*=\s*(?:0(?:\.\d+)?|1(?:\.0+)?)(?=\s|,|;|$)/i.test(cVal);
        if (disablesZoom) {
          findings.push(makeFinding(
            'html-viewport-disable-zoom',
            file,
            offsetToLine(lineStarts, ltPos),
            'viewport 配置禁用了用户缩放（user-scalable=no/0 或 maximum-scale<=1），影响低视力用户与移动端可读性',
            '移除 user-scalable=no/0 与 maximum-scale=1 限制，仅保留 width=device-width, initial-scale=1'
          ));
        }
      }
      continue;
    }

    if (tagLower === 'img' && enableImgAltRule) {
      const hasAlt = parsedAttrs.hasSpread || parsedAttrs.attrs.has('alt');
      if (!hasAlt) {
        findings.push(makeFinding(
          'html-img-missing-alt',
          file,
          offsetToLine(lineStarts, ltPos),
          '<img> 标签缺少 alt 属性，影响读屏器识别与图片加载失败兜底',
          '补充描述性 alt="..."（纯装饰图片可显式设置 alt="" 并配合 aria-hidden="true"）'
        ));
      }
      continue;
    }

    if (tagLower === 'button' && enableIconBtnRule && !isSelfClosing) {
      if (hasNonEmptyLabelAttr(parsedAttrs)) continue;
      const ariaHidden = parsedAttrs.attrs.get('aria-hidden');
      if (ariaHidden && ariaHidden.value.trim().toLowerCase() === 'true') continue;
      if (parsedAttrs.attrs.has('v-text') || parsedAttrs.attrs.has('v-html')) continue;

      const searchLimit = Math.min(scanText.length, gtPos + 1 + 2000);
      const sub = scanText.slice(gtPos + 1, searchLimit);
      const closeMatch = /<\/button\s*>/i.exec(sub);
      if (!closeMatch) continue;
      const body = sub.slice(0, closeMatch.index);
      if (isIconOnlyButtonBody(body, isJsx, allowBraceAttrs)) {
        findings.push(makeFinding(
          'html-icon-button-no-label',
          file,
          offsetToLine(lineStarts, ltPos),
          '纯图标按钮缺少无障碍名称（aria-label / aria-labelledby / title），读屏器无法识别按钮用途',
          '为 <button> 补充有意义的 aria-label（或同时加 title），并为纯装饰性图标添加 aria-hidden="true"'
        ));
      }
    }
  }

  // HTML/Vue 模板内联 style="..." / :style="..." 中的 transition: all（O(n) 两段扫描防 ReDoS）
  if (enableInlineTransitionRule && !isJsx) {
    const inlineStyleRe = /(?<![\w-])(?::|v-bind:)?style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    const inlineTransRe = /(?<![\w-])transition(?:-property|Property)?\s*:\s*([^;{}]+)/gi;
    let sm;
    while ((sm = inlineStyleRe.exec(scanText)) !== null) {
      const styleVal = sm[1] ?? sm[2] ?? '';
      inlineTransRe.lastIndex = 0;
      let tm;
      while ((tm = inlineTransRe.exec(styleVal)) !== null) {
        const rawVal = tm[1].trim();
        const q = rawVal[0] === "'" || rawVal[0] === '"' ? rawVal[0] : '';
        const endQ = q ? rawVal.indexOf(q, 1) : -1;
        const val = q ? rawVal.slice(1, endQ > 0 ? endQ : rawVal.length) : rawVal;
        if (/(?:^|[\s,])all(?![\w-])/i.test(val)) {
          findings.push(makeFinding(
            'css-transition-all',
            file,
            offsetToLine(lineStarts, sm.index),
            '内联样式使用了全属性过渡（transition: all），易触发全量布局重绘与卡顿',
            '改用具体合成层或轻量属性（transform / opacity / color）'
          ));
          break;
        }
      }
    }
  }
}

/**
 * 扫描单个前端文件源码
 * @param {string} source
 * @param {string} [filePath='']
 * @returns {{ filePath: string, findings: Array<{ ruleId: string, severity: 'high'|'medium'|'low', file: string, line: number, message: string, hint: string }> }}
 */
export function auditFrontendSource(source, filePath = '') {
  const displayFile = auditDisplayText(filePath);
  if (typeof source !== 'string' || !source) {
    return { filePath: displayFile, findings: [] };
  }

  try {
    const ext = extname(String(filePath || '')).toLowerCase();
    const unknownExt = !ext;
    const isCssOnly = CSS_ONLY_EXTS.has(ext);
    const isJsx = ext === '.tsx' || ext === '.jsx';
    const isMarkup = !isCssOnly && !isJsx && (MARKUP_EXTS.has(ext) || unknownExt);

    const lineStarts = buildLineStarts(source);
    const findings = [];

    if (isCssOnly) {
      const allowLineComments = ext === '.scss' || ext === '.less';
      scanCssRegion({
        rawCss: source,
        baseOffset: 0,
        file: displayFile,
        lineStarts,
        allowLineComments,
        enableOutlineRule: ext === '.css',
        enableTransitionRule: true,
        enableAnimationRule: true,
        enableModalOverscrollRule: true,
        hasFileFocusVisible: false,
        findings
      });

      // ui-ai-slop-pattern（CSS）
      const codeOnly = stripCss(source, { allowLineComments, maskStrings: false });
      checkAiSlopPattern(codeOnly, lineStarts, displayFile, findings);
    } else if (isJsx) {
      const { stripped, stringRanges, cssTemplateRanges } = analyzeJsxSource(source);

      // TSX/JSX 对象属性里的 transition: 'all ...' / transitionProperty: 'all'（排除字符串示例）
      const objTransRe = /(?<![\w$-])(transition|transitionProperty)\s*:\s*(['"`])((?:\\.|(?!\2)[^\\\r\n])*)\2/g;
      let tm;
      while ((tm = objTransRe.exec(stripped)) !== null) {
        if (isOffsetInRanges(stringRanges, tm.index)) continue;
        const propVal = tm[3];
        if (/(?:^|[\s,])all(?![\w-])/i.test(propVal)) {
          findings.push(makeFinding(
            'css-transition-all',
            displayFile,
            offsetToLine(lineStarts, tm.index),
            '使用了全属性过渡（transition: all / transitionProperty: all），易触发全量布局重绘与卡顿',
            '改用具体合成层或轻量属性（如 transform / opacity / color）'
          ));
        }
      }

      // CSS-in-JS 模板字符串内的 transition: all
      for (const [cStart, cEnd] of cssTemplateRanges) {
        const cssBody = stripped.slice(cStart, cEnd);
        scanCssRegion({
          rawCss: cssBody,
          baseOffset: cStart,
          file: displayFile,
          lineStarts,
          allowLineComments: true,
          enableOutlineRule: false,
          enableTransitionRule: true,
          enableAnimationRule: false,
          enableModalOverscrollRule: false,
          hasFileFocusVisible: false,
          findings
        });
      }

      // JSX 标签规则
      scanMarkupTags({
        scanText: stripped,
        lineStarts,
        file: displayFile,
        isJsx: true,
        allowBraceAttrs: true,
        stringRanges,
        enableViewportRule: true,
        enableIconBtnRule: true,
        enableImgAltRule: true,
        enableInlineTransitionRule: false,
        findings
      });

      checkAiSlopPattern(stripped, lineStarts, displayFile, findings);
    } else if (isMarkup) {
      const { templateOnly, styleRegions } = analyzeMarkupSource(source);

      // 整文件内所有 <style> 块共享是否出现过 :focus-visible 判定
      const strippedStyleRegions = styleRegions.map((r) => ({
        start: r.start,
        stripped: stripCss(r.raw, {
          allowLineComments: r.lang === 'scss' || r.lang === 'less',
          maskStrings: false
        }),
        codeOnly: stripCss(r.raw, {
          allowLineComments: r.lang === 'scss' || r.lang === 'less',
          maskStrings: true
        })
      }));
      const combinedStyleCode = strippedStyleRegions.map((r) => r.codeOnly).join('\n');
      const hasFileFocusVisible = /:focus-visible\b/i.test(combinedStyleCode);
      const allowOutlineInStyle = ext === '.vue' || ext === '.html' || ext === '.htm' || ext === '.svelte' || ext === '.astro' || unknownExt;
      const allowTransitionInStyle = TRANSITION_EXTS.has(ext) || unknownExt;

      for (const region of styleRegions) {
        scanCssRegion({
          rawCss: region.raw,
          baseOffset: region.start,
          file: displayFile,
          lineStarts,
          allowLineComments: region.lang === 'scss' || region.lang === 'less',
          enableOutlineRule: allowOutlineInStyle,
          enableTransitionRule: allowTransitionInStyle,
          enableAnimationRule: false,
          enableModalOverscrollRule: false,
          hasFileFocusVisible,
          findings
        });
      }

      // 若为无扩展名纯 CSS 片段（既无 <style> 也无常见 HTML 标签）兜底按 CSS 扫描
      if (unknownExt && styleRegions.length === 0 && !/<[a-zA-Z][^>]*>/.test(templateOnly)) {
        scanCssRegion({
          rawCss: source,
          baseOffset: 0,
          file: displayFile,
          lineStarts,
          allowLineComments: false,
          enableOutlineRule: true,
          enableTransitionRule: true,
          enableAnimationRule: true,
          enableModalOverscrollRule: true,
          hasFileFocusVisible: false,
          findings
        });
      } else {
        const allowBraceAttrs = ext === '.svelte' || ext === '.astro';
        scanMarkupTags({
          scanText: templateOnly,
          lineStarts,
          file: displayFile,
          isJsx: false,
          allowBraceAttrs,
          stringRanges: [],
          enableViewportRule: MARKUP_EXTS.has(ext) || unknownExt,
          enableIconBtnRule: MARKUP_EXTS.has(ext) || unknownExt,
          enableImgAltRule: MARKUP_EXTS.has(ext) || unknownExt,
          enableInlineTransitionRule: TRANSITION_EXTS.has(ext) || unknownExt,
          findings
        });
      }

      if (SLOP_EXTS.has(ext) || unknownExt) {
        checkAiSlopPatternSegments(
          [
            { baseOffset: 0, text: templateOnly },
            ...strippedStyleRegions.map((r) => ({ baseOffset: r.start, text: r.stripped }))
          ],
          lineStarts,
          displayFile,
          findings
        );
      }
    }

    findings.sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    return { filePath: displayFile, findings: findings.map(displayFinding) };
  } catch {
    return { filePath: displayFile, findings: [] };
  }
}

const PURPLE_COLOR_RE = /(?:#(?:6366f1|8b5cf6|a855f7|7c3aed|9333ea|4f46e5)(?![0-9a-f])|\b(?:purple|indigo|violet)-[56]00\b)/i;
const GRADIENT_RE = /(?:linear-gradient\s*\(|bg-gradient-to-|bg-linear-to-)/i;
const CSS_VAR_RE = /var\(\s*--[a-z0-9_-]+/i;

function checkAiSlopPatternSegments(segments, lineStarts, file, findings) {
  let hasPurple = false;
  let firstGradientOffset = -1;

  for (const seg of segments) {
    if (!seg.text) continue;
    if (CSS_VAR_RE.test(seg.text)) return;
    if (!hasPurple && PURPLE_COLOR_RE.test(seg.text)) {
      hasPurple = true;
    }
    const gm = GRADIENT_RE.exec(seg.text);
    if (gm) {
      const absOffset = seg.baseOffset + gm.index;
      if (firstGradientOffset === -1 || absOffset < firstGradientOffset) {
        firstGradientOffset = absOffset;
      }
    }
  }

  if (!hasPurple || firstGradientOffset === -1) return;
  findings.push(makeFinding(
    'ui-ai-slop-pattern',
    file,
    offsetToLine(lineStarts, firstGradientOffset),
    '同一文件出现紫/靛蓝渐变配色且未使用语义 CSS 变量 var(--*)，疑似未校准模板风格线索',
    '核实是否已有项目设计系统 Token；新建界面建议先锁定克制色板与语义变量'
  ));
}

function checkAiSlopPattern(text, lineStarts, file, findings) {
  checkAiSlopPatternSegments([{ baseOffset: 0, text }], lineStarts, file, findings);
}

/**
 * 批量扫描前端文件列表（自动过滤非前端文件与不存在路径，Fail-Open）
 * @param {string[]} filePaths
 * @param {{ cwd?: string, maxFileBytes?: number, maxFindingsPerFile?: number }} [opts]
 * @returns {{ scannedFiles: string[], findings: Array<{ ruleId: string, severity: 'high'|'medium'|'low', file: string, line: number, message: string, hint: string }>, summary: { total: number, high: number, medium: number, low: number, byRule: Record<string, number> } }}
 */
export function auditFrontendFiles(filePaths, opts = {}) {
  const emptyReport = () => ({
    scannedFiles: [],
    findings: [],
    summary: { total: 0, high: 0, medium: 0, low: 0, byRule: {} }
  });

  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return emptyReport();
  }

  const cwd = typeof opts?.cwd === 'string' && opts.cwd.trim() ? opts.cwd : process.cwd();
  const maxFileBytes = Number.isFinite(opts?.maxFileBytes) && opts.maxFileBytes > 0
    ? opts.maxFileBytes
    : DEFAULT_MAX_FILE_BYTES;
  const maxFindingsPerFile = Number.isFinite(opts?.maxFindingsPerFile) && opts.maxFindingsPerFile > 0
    ? Math.floor(opts.maxFindingsPerFile)
    : DEFAULT_MAX_FINDINGS_PER_FILE;

  const scannedFiles = [];
  const findings = [];
  const seenAbs = new Set();

  for (const rawPath of filePaths) {
    const cleanPath = String(rawPath || '').trim();
    if (!cleanPath || !isFrontendUiPath(cleanPath)) continue;

    let absPath;
    try {
      absPath = resolve(cwd, cleanPath);
    } catch {
      continue;
    }
    const dedupKey = absPath.toLowerCase();
    if (seenAbs.has(dedupKey)) continue;
    seenAbs.add(dedupKey);

    try {
      if (!existsSync(absPath)) continue;
      const st = statSync(absPath);
      if (!st.isFile() || st.size === 0 || st.size > maxFileBytes) continue;
      const source = readFileSync(absPath, 'utf8');
      scannedFiles.push(auditDisplayText(cleanPath));
      const res = auditFrontendSource(source, cleanPath);
      if (Array.isArray(res.findings) && res.findings.length > 0) {
        findings.push(...res.findings.slice(0, maxFindingsPerFile));
      }
    } catch {
      // Fail-Open：跳过读取或解析异常文件
    }
  }

  const summary = {
    total: findings.length,
    high: 0,
    medium: 0,
    low: 0,
    byRule: {}
  };

  for (const item of findings) {
    if (item.severity === 'high') summary.high += 1;
    else if (item.severity === 'medium') summary.medium += 1;
    else summary.low += 1;
    summary.byRule[item.ruleId] = (summary.byRule[item.ruleId] || 0) + 1;
  }

  return { scannedFiles, findings, summary };
}

/**
 * 将扫描结果格式化为紧凑的多行文本（无命中返回空字符串）
 * - 全部 high 级高危缺陷优先置顶且免受 maxItems 预算截断，防止高危无障碍/焦点硬伤被中低危淹没
 * - 路径、描述与建议均经单行控制字符/ANSI/Bidi 清洗，防止终端输出污染
 * @param {ReturnType<typeof auditFrontendFiles>} report
 * @param {{ maxItems?: number }} [opts]
 * @returns {string}
 */
export function formatUiAuditFindings(report, opts = {}) {
  const items = Array.isArray(report?.findings) ? report.findings : [];
  if (items.length === 0) return '';

  const maxItems = normalizePositiveInt(opts?.maxItems, DEFAULT_MAX_FORMAT_ITEMS);

  const highItems = [];
  const otherItems = [];
  for (const item of items) {
    if (item?.severity === 'high') highItems.push(item);
    else otherItems.push(item);
  }

  let shown;
  let highGuaranteedOverflow = false;
  if (highItems.length > maxItems) {
    // 预算外高危保底：当 high 条数超过 maxItems 时全量输出全部 high，只省略 medium/low
    shown = highItems;
    highGuaranteedOverflow = true;
  } else {
    const remain = maxItems - highItems.length;
    shown = [...highItems, ...otherItems.slice(0, remain)];
  }

  const lines = shown.map((f) => {
    const sev = auditDisplayText(f?.severity || 'low', { singleLine: true });
    const file = auditDisplayText(f?.file || '', { singleLine: true });
    const lineNo = Number.isFinite(f?.line) ? f.line : 0;
    const ruleId = auditDisplayText(f?.ruleId || '', { singleLine: true });
    const msg = auditDisplayText(f?.message || '', { singleLine: true });
    const hint = auditDisplayText(f?.hint || '', { singleLine: true });
    return `- [${sev}] ${file}:${lineNo} (${ruleId}) ${msg}${hint ? `；建议：${hint}` : ''}`;
  });

  const omitted = items.length - shown.length;
  if (omitted > 0) {
    lines.push(
      highGuaranteedOverflow
        ? `... 其余 ${omitted} 条静态扫描线索已省略（共 ${items.length} 条，已免截断保底全部 ${highItems.length} 条高危）`
        : `... 其余 ${omitted} 条静态扫描线索已省略（共 ${items.length} 条）`
    );
  }
  if (opts?.withRubric) {
    const hitRuleIds = [...new Set(shown.map((f) => f?.ruleId).filter(Boolean))];
    if (hitRuleIds.length > 0) {
      lines.push('', '复核准则（先剔除误报再修复，严禁为凑 0 告警修改合理代码）：');
      for (const rid of hitRuleIds) {
        const meta = RULE_META_MAP.get(rid);
        if (!meta) continue;
        lines.push(`* ${rid}`);
        if (meta.keepWhen?.length) lines.push(`  - 保留条件 (keepWhen)：${meta.keepWhen.join('；')}`);
        if (meta.dropWhen?.length) lines.push(`  - 误报排除 (dropWhen)：${meta.dropWhen.join('；')}`);
      }
    }
  }
  return lines.join('\n');
}
