/**
 * 天工（TianGong）技能静态体检与跨源查重引擎
 * - 零第三方运行时依赖，100% 离线，全链路 Fail-Open
 * - 复用 skill-library.mjs 解析原语、privacy-redact.mjs 脱敏规则与 audit-display.mjs 展示清洗
 * - 每条规则均携带结构化 keepWhen / dropWhen 复核契约，避免为凑 0 告警误改安全文案
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { auditDisplayText, displayFinding } from './audit-display.mjs';
import { estimateTokens, normalizePositiveInt } from './cli-contract.mjs';
import {
  ADJACENT_PREFIX_PLACEHOLDER_RE,
  ADJACENT_SUFFIX_PLACEHOLDER_RE,
  BIDI_CONTROL_RE,
  CONVERSATION_FIXTURE_LINE_RE,
  CONVERSATION_REGEX_LITERAL_RE,
  CONVERSATION_URI_RE,
  POSIX_USER_PATH_RE,
  SECRET_PATTERNS,
  SECRET_PLACEHOLDER_RE,
  WIN_USER_PATH_RE,
  isPlaceholderUsername,
  redactCredentialsDeep
} from './privacy-redact.mjs';
import {
  canonicalSkillText,
  frontmatterValue,
  isValidSkillName,
  parseSkillDocument
} from './skill-library.mjs';

export const DEFAULT_MAX_DESC_CHARS = 1024;
export const DEFAULT_WARN_DESC_CHARS = 600;
export const DEFAULT_MAX_BODY_LINES = 400;
export const DEFAULT_MAX_BODY_BYTES = 18 * 1024;
export const DEFAULT_MAX_SKILL_FILES = 500;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FORMAT_ITEMS = 12;

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'release',
  '.worktrees',
  '.test-profile',
  'out',
  'build',
  '.vs',
  '__pycache__'
]);

const BOUNDARY_RE = /(?:不用于|不要用于|不适用|不触发|仅手动|仅在手动|仅(?:由)?用户手动调用|用户手动调用本技能时执行|不走本流程|不走此流程|仅在用户|交由|除外|排除|避免用于|跳过|do\s+not\s+trigger|don['’]t\s+trigger|do\s+not\s+use|don['’]t\s+use|not\s+for\b|avoid\s+using|skip\s+for|manual\s+only|only\s+when\s+explicitly)/i;
const IMPERATIVE_RE = /(?:严禁|绝对禁止|必须|务必|严防|\bMANDATORY\b|\bMUST\b|\bNEVER\b|\bDO\s+NOT\b)/g;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
const PLACEHOLDER_PATH_RE = /<[^>\s]+>|\{\{[^}]+\}\}|\$\{[^}]+\}|^path\/to\//i;
const REMOTE_SCHEME_RE = /^(?:https?:|file:|mailto:|tel:|data:|javascript:|conversation:|#)/i;

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'user', 'users',
  'asks', 'ask', 'use', 'using', 'used', 'skill', 'skills', 'tool', 'tools',
  'agent', 'agents', 'into', 'over', 'your', 'about', 'only', 'also', 'such',
  'can', 'will', 'should', 'must', 'not', 'are', 'you', 'all', 'any', 'how',
  'what', 'where', 'which', 'than', 'then', 'more', 'other', 'based', 'work',
  'tasks', 'task', 'help', 'helps', 'guide', 'guidance', 'best', 'practices',
  'trigger', 'immediately', 'triggers', 'including', 'file', 'files', 'code'
]);

const ZH_STOP_BIGRAMS = new Set([
  '用于', '使用', '技能', '用户', '触发', '处理', '进行', '以及', '或者', '需要',
  '可以', '不要', '避免', '通过', '支持', '适用', '基于', '相关', '工具', '项目',
  '问题', '系统', '管理', '开发', '生成', '自动', '本地', '文件', '数据', '代码',
  '任务', '流程', '规范', '建议', '方案', '模式', '当前', '所有', '各种', '默认'
]);

export const SKILL_AUDIT_RULES = Object.freeze([
  Object.freeze({
    id: 'skill-frontmatter-schema',
    severity: 'high',
    summary: 'SKILL.md 缺少合法 YAML frontmatter、name/description 缺失、名称与目录不符或含 UTF-8 BOM',
    hint: '使用 UTF-8 无 BOM 编码并在文件首部补充合法 YAML frontmatter（name 与父目录名一致且含非空 description）',
    keepWhen: Object.freeze([
      '目标是供宿主或插件市场正式加载的 SKILL.md',
      'frontmatter 的 name 与所在文件夹名不一致、缺少 description 或文件带 UTF-8 BOM'
    ]),
    dropWhen: Object.freeze([
      '文件仅为文档/测试用的示例片段且位于 examples/ 或 fixtures/ 目录',
      '宿主明确要求特殊命名且该技能不走标准 SKILL.md 发现链路'
    ])
  }),
  Object.freeze({
    id: 'skill-description-budget',
    severity: 'high',
    summary: 'SKILL.md 的 description 超出字符/Token 预算上限（硬红线 1024 字符，建议 <= 600 字符）',
    hint: '精简 description 至高信噪比触发词与简短反向排除边界，将实施细节移入正文或 references/',
    keepWhen: Object.freeze([
      '技能会常驻注入每轮系统提示词清单且 description 超过 1024 字符（或超过 600 字符且含冗长步骤说明）'
    ]),
    dropWhen: Object.freeze([
      '仅超过 600 字符提醒线（未超 1024 硬上限）且已确认每句均为高区分度触发/反触发边界'
    ])
  }),
  Object.freeze({
    id: 'skill-missing-boundary',
    severity: 'medium',
    summary: 'description 与正文首屏缺少反向排除边界（未说明“不用于/不要用于/DO NOT trigger”场景）',
    hint: '在 description 末尾补 1 句明确反向排除（说明哪些相邻任务不触发或交由哪个技能处理）',
    keepWhen: Object.freeze([
      '技能依靠自然语言自动匹配触发，且覆盖面较宽容易与日常开发或相邻技能误撞'
    ]),
    dropWhen: Object.freeze([
      '技能明确声明仅通过显式斜杠指令手动调用（disable-model-invocation: true 或仅手动 /cmd）'
    ])
  }),
  Object.freeze({
    id: 'skill-broken-local-link',
    severity: 'high',
    summary: '技能正文存在断链的本地相对路径、本机个人绝对路径、疑似凭据、Bidi 隐藏字符或 emoji',
    hint: '修复失效的相对链接，移除个人绝对路径/凭据/Bidi 字符与 emoji，改用相对路径或通用占位符',
    keepWhen: Object.freeze([
      '相对 Markdown 链接指向的参考文件或脚本实际不存在',
      '面向公开/跨机分发的技能中出现真实本机绝对路径、凭据、conversation:// UUID 或 Bidi 控制字符'
    ]),
    dropWhen: Object.freeze([
      '链接处于示例说明中且明确为占位路径模板',
      '仅限本机私用（~/.gemini/config/skills 或 ~/.claude/skills）且有意绑定本机脚本绝对路径'
    ])
  }),
  Object.freeze({
    id: 'skill-oversized-monolith',
    severity: 'medium',
    summary: 'SKILL.md 正文体量过大（超行数或字节阈值）且未拆分 references/ 按需资料',
    hint: '保留核心决策树、红线与工作流主干在 SKILL.md，将长模板、大对照表与细则下沉至同目录 references/',
    keepWhen: Object.freeze([
      'SKILL.md 超过 400 行或 18 KB，且包含大段模板、速查表或可按需查阅的参考案例'
    ]),
    dropWhen: Object.freeze([
      '同目录已建立 references/ 并已完成拆分，主体已不可再压缩',
      '由外部上游同步维护且策略规定不改动上游原文'
    ])
  }),
  Object.freeze({
    id: 'skill-imperative-bloat',
    severity: 'low',
    summary: '强硬指令词（严禁/必须/MANDATORY/MUST/NEVER）密度过高，可能导致模型对真正红线脱敏',
    hint: '仅对不可退让的安全/正确性红线保留强硬措辞，将一般流程说明改写为清晰动词步骤',
    keepWhen: Object.freeze([
      '几乎每条普通建议都冠以“严禁/必须/MANDATORY”，导致真正高危约束淹没在噪音中'
    ]),
    dropWhen: Object.freeze([
      '技能本身属于安全围栏、合规审校或强门禁短协议，每条约束确为硬红线'
    ])
  }),
  Object.freeze({
    id: 'skill-name-or-trigger-collision',
    severity: 'high',
    summary: '检测到跨来源同名技能撞车，或两个技能的 description 触发词高度重叠且未声明分工边界',
    hint: '同名冲突须合并或退役旧副本；触发重叠须在双方 description 中明确分工与反向排除边界',
    keepWhen: Object.freeze([
      '两个不同路径加载了完全同名的技能（high），或两个技能覆盖高度相近意图且易互相抢触发（medium）'
    ]),
    dropWhen: Object.freeze([
      '一方为另一方的构建产物/镜像副本而非并行加载源',
      '两个技能属于明确互补关系且在实际分工上互不冲突（建议补一句互引排除以消除提醒）'
    ])
  }),
  Object.freeze({
    id: 'skill-unregistered-asset',
    severity: 'low',
    summary: '工作区内存在未纳入分发清单（如 DEPLOY_FILES 或插件清单）的孤儿 SKILL.md',
    hint: '确认该技能是否需要随插件/市场发布；需发布则补入分发清单，内部专用则移入 .agents/skills/ 或标 draft',
    keepWhen: Object.freeze([
      '新建的正式技能忘记登记到 release-package.mjs 的 DEPLOY_FILES 或对应插件 plugin.json'
    ]),
    dropWhen: Object.freeze([
      '文件属于尚未发布的实验草稿（建议 frontmatter 标注 draft: wip）或仓内自用研发技能'
    ])
  })
]);

const RULE_META_MAP = new Map(SKILL_AUDIT_RULES.map((r) => [r.id, r]));

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function maskPreservingNewlines(text, start, end) {
  let out = '';
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    out += (ch === '\n' || ch === '\r') ? ch : ' ';
  }
  return out;
}

function offsetToLine(text, offset) {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * 遮罩 Markdown 围栏代码块内容，保留行号对齐
 */
function maskFencedCodeBlocks(text) {
  const lines = text.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  const out = [];

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const cr = rawLine.endsWith('\r') ? '\r' : '';
    const trimmed = line.trimStart();
    if (!inFence) {
      const m = trimmed.match(/^(`{3,}|~{3,})/);
      if (m) {
        inFence = true;
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        out.push(' '.repeat(line.length) + cr);
        continue;
      }
      out.push(rawLine);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      out.push(' '.repeat(line.length) + cr);
      if (closeRe.test(trimmed)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

/**
 * 遮罩单行内联代码片段（`...`），保留行号与字符偏移，防止示例 Markdown 链接误报
 */
function maskInlineCodeSpans(text) {
  return String(text || '').replace(/`[^`\r\n]+`/g, (m) => ' '.repeat(m.length));
}

function makeFinding(ruleId, file, line, message, opts = {}) {
  const meta = RULE_META_MAP.get(ruleId);
  return displayFinding({
    ruleId,
    severity: opts.severity || meta?.severity || 'medium',
    file: normalizeSlashes(file),
    line: Math.max(1, Number(line) || 1),
    message: auditDisplayText(message || meta?.summary || '', { singleLine: true }),
    hint: auditDisplayText(opts.hint || meta?.hint || '', { singleLine: true }),
    keepWhen: [...(meta?.keepWhen || [])],
    dropWhen: [...(meta?.dropWhen || [])]
  });
}

function resolveRealKey(absPath) {
  try {
    return realpathSync(absPath).toLowerCase();
  } catch {
    return resolve(absPath).toLowerCase();
  }
}

/**
 * 递归发现目标路径下的 SKILL.md 文件
 */
export function discoverSkillFiles(targets, opts = {}) {
  const workspaceRoot = resolve(opts.workspaceRoot || process.cwd());
  const maxFiles = normalizePositiveInt(opts.maxFiles, DEFAULT_MAX_SKILL_FILES);
  const list = Array.isArray(targets) ? targets : [targets];
  const found = [];
  const seen = new Set();

  const pushFile = (absPath, sourceRoot, isCompare) => {
    if (found.length >= maxFiles) return;
    const key = resolveRealKey(absPath);
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      absPath,
      sourceRoot,
      isCompare: Boolean(isCompare)
    });
  };

  const walk = (dir, sourceRoot, isCompare) => {
    if (found.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full, sourceRoot, isCompare);
      } else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
        pushFile(full, sourceRoot, isCompare);
      }
    }
  };

  for (const item of list) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const isCompare = typeof item === 'object' && Boolean(item?.isCompare);
    if (!rawPath || !String(rawPath).trim()) continue;
    const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath);
    let stat;
    try {
      stat = lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isFile()) {
      if (basename(abs).toLowerCase() === 'skill.md') {
        pushFile(abs, dirname(dirname(abs)), isCompare);
      }
    } else if (stat.isDirectory()) {
      walk(abs, abs, isCompare);
    }
  }

  return found;
}

function displayRelPath(absPath, workspaceRoot) {
  const rel = relative(workspaceRoot, absPath);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return normalizeSlashes(rel);
  }
  return normalizeSlashes(absPath);
}

function hasReferencesDir(skillDir) {
  try {
    const refDir = join(skillDir, 'references');
    if (!existsSync(refDir)) return false;
    const st = lstatSync(refDir);
    if (!st.isDirectory()) return false;
    return readdirSync(refDir).length > 0;
  } catch {
    return false;
  }
}

function extractTriggerTokens(text) {
  const clean = String(text || '').toLowerCase();
  const tokens = new Set();

  // 英文词元（>=3 字符）
  for (const m of clean.matchAll(/[a-z][a-z0-9_-]{2,}/g)) {
    const w = m[0];
    if (EN_STOPWORDS.has(w)) continue;
    tokens.add(w);
    if (w.includes('-') || w.includes('_')) {
      for (const part of w.split(/[-_]+/)) {
        if (part.length >= 3 && !EN_STOPWORDS.has(part)) tokens.add(part);
      }
    }
  }

  // 中文连续字块提取 2-gram
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0];
    for (let i = 0; i < seg.length - 1; i += 1) {
      const bi = seg.slice(i, i + 2);
      if (!ZH_STOP_BIGRAMS.has(bi)) tokens.add(bi);
    }
  }

  return tokens;
}

function mentionsOtherSkill(desc, otherName) {
  if (!desc || !otherName || otherName.length < 3) return false;
  return desc.toLowerCase().includes(otherName.toLowerCase());
}

function detectRegisteredSkillPaths(workspaceRoot) {
  const registered = new Set();
  const releasePkgPath = join(workspaceRoot, 'src', 'core', 'release-package.mjs');
  if (existsSync(releasePkgPath)) {
    try {
      const src = readFileSync(releasePkgPath, 'utf8');
      const deployMatch = src.match(/export\s+const\s+DEPLOY_FILES\s*=\s*Object\.freeze\s*\(\s*\[([\s\S]*?)\]\s*\)/);
      const scope = deployMatch ? deployMatch[1] : '';
      for (const m of scope.matchAll(/['"](skills\/[^'"]+\/SKILL\.md)['"]/g)) {
        registered.add(resolveRealKey(join(workspaceRoot, m[1])));
      }
    } catch {
      // Fail-Open
    }
  }
  return registered;
}

function isUnderInternalAgentSkills(absPath) {
  const norm = normalizeSlashes(absPath).toLowerCase();
  return norm.includes('/.agents/skills/') || norm.includes('/.github/skills/');
}

function checkBrokenLinksAndHygiene(rawText, maskedText, absPath, relLabel, findings) {
  const skillDir = dirname(absPath);
  const linkScanText = maskInlineCodeSpans(maskedText);

  // 1. 相对 Markdown 链接核验（在遮罩代码块与内联代码后的文本上检查）
  MD_LINK_RE.lastIndex = 0;
  let m;
  while ((m = MD_LINK_RE.exec(linkScanText)) !== null) {
    const rawTarget = String(m[1] || '').trim();
    if (!rawTarget) continue;
    const cleaned = rawTarget.replace(/^<|>$/g, '').split(/\s+/)[0];
    if (!cleaned || REMOTE_SCHEME_RE.test(cleaned) || PLACEHOLDER_PATH_RE.test(cleaned)) continue;
    const noHash = cleaned.split('#')[0].split('?')[0];
    if (!noHash) continue;

    const lineNo = offsetToLine(linkScanText, m.index);
    if (isAbsolute(noHash) || /^[A-Za-z]:[\\/]/.test(noHash)) {
      findings.push(makeFinding(
        'skill-broken-local-link',
        relLabel,
        lineNo,
        `Markdown 链接使用了绝对路径：${noHash}`,
        { hint: '改用相对路径引用同技能或同仓库内文件' }
      ));
      continue;
    }

    let decoded = noHash;
    try {
      decoded = decodeURIComponent(noHash);
    } catch {
      decoded = noHash;
    }
    if (decoded.includes('\0')) {
      findings.push(makeFinding(
        'skill-broken-local-link',
        relLabel,
        lineNo,
        `Markdown 链接包含非法空字节：${noHash}`,
        { hint: '移除链接中的非法编码字符并修正路径' }
      ));
      continue;
    }
    let targetExists = false;
    try {
      targetExists = existsSync(resolve(skillDir, decoded));
    } catch {
      targetExists = false;
    }
    if (!targetExists) {
      findings.push(makeFinding(
        'skill-broken-local-link',
        relLabel,
        lineNo,
        `相对链接目标不存在：${noHash}`,
        { hint: '修正链接路径或补齐对应参考文件' }
      ));
    }
  }

  // 2. 凭据扫描（全文检查，允许显式占位符，同时复用 redactCredentialsDeep 覆盖更广规则集）
  const rawLines = rawText.split(/\r?\n/);
  let secretHit = false;
  for (const pat of SECRET_PATTERNS) {
    pat.re.lastIndex = 0;
    let sm;
    while ((sm = pat.re.exec(rawText)) !== null) {
      const token = sm[0];
      const lineNo = offsetToLine(rawText, sm.index);
      const lineText = rawLines[lineNo - 1] || '';
      const before = rawText.slice(Math.max(0, sm.index - 24), sm.index);
      const after = rawText.slice(sm.index + token.length, sm.index + token.length + 24);
      if (
        SECRET_PLACEHOLDER_RE.test(token) ||
        ADJACENT_PREFIX_PLACEHOLDER_RE.test(before) ||
        ADJACENT_SUFFIX_PLACEHOLDER_RE.test(after) ||
        (pat.allowLinePlaceholder && SECRET_PLACEHOLDER_RE.test(lineText))
      ) {
        continue;
      }
      secretHit = true;
      findings.push(makeFinding(
        'skill-broken-local-link',
        relLabel,
        lineNo,
        `检测到疑似明文凭据（${pat.label}）`,
        { hint: '立即移除明文密钥或替换为安全占位符' }
      ));
    }
  }
  if (!secretHit) {
    const deepCheck = redactCredentialsDeep(rawText);
    if (deepCheck.count > 0) {
      findings.push(makeFinding(
        'skill-broken-local-link',
        relLabel,
        1,
        `检测到 ${deepCheck.count} 处疑似扩展凭据或敏感密钥模式`,
        { hint: '核查正文与代码块中的密钥/Token 示例，改用安全占位符' }
      ));
    }
  }

  // 3. 个人用户目录绝对路径检查（全文检查含代码块，仅豁免显式占位用户名）
  WIN_USER_PATH_RE.lastIndex = 0;
  while ((m = WIN_USER_PATH_RE.exec(rawText)) !== null) {
    const userSeg = m[2];
    if (isPlaceholderUsername(userSeg)) continue;
    findings.push(makeFinding(
      'skill-broken-local-link',
      relLabel,
      offsetToLine(rawText, m.index),
      '正文包含个人本机绝对路径（Windows 用户目录）',
      { hint: '改用 ~ 缩写、环境变量或相对路径，避免泄露本机路径' }
    ));
  }
  POSIX_USER_PATH_RE.lastIndex = 0;
  while ((m = POSIX_USER_PATH_RE.exec(rawText)) !== null) {
    const userSeg = m[3];
    if (isPlaceholderUsername(userSeg)) continue;
    findings.push(makeFinding(
      'skill-broken-local-link',
      relLabel,
      offsetToLine(rawText, m.index),
      '正文包含个人本机绝对路径（POSIX 用户目录）',
      { hint: '改用 ~ 缩写、环境变量或相对路径，避免泄露本机路径' }
    ));
  }

  // 4. 真实会话 URI（全文检查）、Bidi 控制字符与 emoji 检查
  CONVERSATION_URI_RE.lastIndex = 0;
  while ((m = CONVERSATION_URI_RE.exec(rawText)) !== null) {
    const lineNo = offsetToLine(rawText, m.index);
    const lineText = rawLines[lineNo - 1] || '';
    if (CONVERSATION_FIXTURE_LINE_RE.test(lineText) || CONVERSATION_REGEX_LITERAL_RE.test(lineText)) continue;
    findings.push(makeFinding(
      'skill-broken-local-link',
      relLabel,
      lineNo,
      '正文包含真实 conversation:// 会话链接',
      { hint: '移除私有会话链接或改用通用示例占位符' }
    ));
  }

  BIDI_CONTROL_RE.lastIndex = 0;
  const bidiMatch = BIDI_CONTROL_RE.exec(rawText);
  if (bidiMatch) {
    findings.push(makeFinding(
      'skill-broken-local-link',
      relLabel,
      offsetToLine(rawText, bidiMatch.index),
      '检测到隐藏 Unicode Bidi 方向控制字符',
      { hint: '删除所有不可见方向控制字符以防视觉伪造' }
    ));
  }

  const maskedLines = maskedText.split(/\r?\n/);
  for (let i = 0; i < maskedLines.length; i += 1) {
    if (EMOJI_RE.test(maskedLines[i])) {
      findings.push(makeFinding(
        'skill-broken-local-link',
        relLabel,
        i + 1,
        '正文包含 emoji 字符',
        { severity: 'low', hint: '移除正文 emoji 保持纯文本规范一致' }
      ));
      break;
    }
  }
}

/**
 * 对一组路径/目录执行技能静态体检与跨源查重
 * @param {Array<string|{ path: string, isCompare?: boolean }>} targets
 * @param {object} [opts]
 */
export function auditSkillPaths(targets, opts = {}) {
  const workspaceRoot = resolve(opts.workspaceRoot || process.cwd());
  const maxDescChars = normalizePositiveInt(opts.maxDescChars, DEFAULT_MAX_DESC_CHARS);
  const warnDescChars = Math.min(normalizePositiveInt(opts.warnDescChars, DEFAULT_WARN_DESC_CHARS), maxDescChars);
  const maxBodyLines = normalizePositiveInt(opts.maxBodyLines, DEFAULT_MAX_BODY_LINES);
  const maxBodyBytes = normalizePositiveInt(opts.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
  const checkManifest = Boolean(opts.checkManifest);

  const discovered = discoverSkillFiles(targets, {
    workspaceRoot,
    maxFiles: opts.maxFiles
  });

  const registeredTianGongPaths = checkManifest ? detectRegisteredSkillPaths(workspaceRoot) : new Set();
  const findings = [];
  const metrics = [];
  const parsedList = [];

  for (const entry of discovered) {
    const { absPath, sourceRoot, isCompare } = entry;
    const relLabel = displayRelPath(absPath, workspaceRoot);
    let buf;
    try {
      const st = lstatSync(absPath);
      if (st.size > DEFAULT_MAX_FILE_BYTES) {
        if (!isCompare) {
          findings.push(makeFinding(
            'skill-oversized-monolith',
            relLabel,
            1,
            `SKILL.md 文件体积过大（${st.size} 字节，超出 512 KB 校验上限）`
          ));
        }
        continue;
      }
      buf = readFileSync(absPath);
    } catch {
      continue;
    }

    const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
    const rawText = (hasBom ? buf.subarray(3) : buf).toString('utf8');
    const canonical = canonicalSkillText(rawText);
    const parsed = parseSkillDocument(canonical);
    const fm = parsed.frontmatter || '';
    const skillName = frontmatterValue(fm, 'name');
    const description = frontmatterValue(fm, 'description');
    const draftFlag = frontmatterValue(fm, 'draft');
    const manualOnlyFlag = /^true$/i.test(frontmatterValue(fm, 'disable-model-invocation'));
    const dirName = basename(dirname(absPath));
    const hasRefs = hasReferencesDir(dirname(absPath));

    // 直接复用 parseSkillDocument 切分出的 preamble + sections，与 YAML `---`/`...` 结束符严格一致
    const bodyLinesArr = [
      ...(Array.isArray(parsed.preamble) ? parsed.preamble : []),
      ...(Array.isArray(parsed.sections) ? parsed.sections.flatMap((s) => s.lines || []) : [])
    ];
    const bodyText = bodyLinesArr.join('\n').replace(/^\n+/, '');
    const bodyLines = bodyText ? bodyText.split('\n').length : 0;
    const bodyBytes = Buffer.byteLength(bodyText, 'utf8');
    const descChars = description.length;
    const descTokens = estimateTokens(description);
    const headChunk = `${description}\n${bodyText.split('\n').slice(0, 40).join('\n')}`;
    const hasBoundary = manualOnlyFlag || BOUNDARY_RE.test(headChunk);

    const metaItem = {
      name: skillName || dirName,
      dirName,
      file: relLabel,
      absPath,
      sourceRoot: normalizeSlashes(sourceRoot),
      isCompare,
      descChars,
      descTokens,
      bodyLines,
      bodyBytes,
      hasBoundary,
      hasReferences: hasRefs,
      isDraft: Boolean(draftFlag)
    };
    metrics.push(metaItem);
    parsedList.push({
      ...metaItem,
      description,
      tokens: extractTriggerTokens(description)
    });

    // compare 目录仅参与跨源撞车与重叠检测，不把外部参考库自身规范瑕疵混入目标告警
    if (isCompare) continue;

    // 规则 1: frontmatter schema & BOM
    if (hasBom) {
      findings.push(makeFinding(
        'skill-frontmatter-schema',
        relLabel,
        1,
        'SKILL.md 包含 UTF-8 BOM 头，应改为 UTF-8 无 BOM'
      ));
    }
    if (!fm) {
      findings.push(makeFinding(
        'skill-frontmatter-schema',
        relLabel,
        1,
        'SKILL.md 缺少 YAML frontmatter（--- ... ---）'
      ));
    } else {
      if (!skillName) {
        findings.push(makeFinding('skill-frontmatter-schema', relLabel, 1, 'frontmatter 缺少非空 name 字段'));
      } else {
        if (!isValidSkillName(skillName)) {
          findings.push(makeFinding('skill-frontmatter-schema', relLabel, 1, `技能名称不合法：${skillName}`));
        }
        if (skillName !== dirName) {
          findings.push(makeFinding(
            'skill-frontmatter-schema',
            relLabel,
            1,
            `frontmatter name (${skillName}) 与父目录名 (${dirName}) 不一致`
          ));
        }
      }
      if (!description) {
        findings.push(makeFinding('skill-frontmatter-schema', relLabel, 1, 'frontmatter 缺少非空 description 字段'));
      }
    }

    // 规则 2: description 预算
    if (descChars > maxDescChars) {
      findings.push(makeFinding(
        'skill-description-budget',
        relLabel,
        1,
        `description 长度 ${descChars} 字符（约 ${descTokens} tokens），超出硬红线 ${maxDescChars} 字符`,
        { severity: 'high' }
      ));
    } else if (descChars > warnDescChars) {
      findings.push(makeFinding(
        'skill-description-budget',
        relLabel,
        1,
        `description 长度 ${descChars} 字符（约 ${descTokens} tokens），超过建议值 ${warnDescChars} 字符`,
        { severity: 'medium' }
      ));
    }

    // 规则 3: 反向排除边界
    if (description && !hasBoundary) {
      findings.push(makeFinding(
        'skill-missing-boundary',
        relLabel,
        1,
        'description 与正文首屏未声明反向排除边界（不用于/DO NOT trigger），易在无关场景误触发'
      ));
    }

    // 规则 4: 相对链接、凭据、本机绝对路径、Bidi 与 emoji
    const maskedText = maskFencedCodeBlocks(rawText);
    checkBrokenLinksAndHygiene(rawText, maskedText, absPath, relLabel, findings);

    // 规则 5: 巨型单体未拆分
    if ((bodyLines > maxBodyLines || bodyBytes > maxBodyBytes) && !hasRefs) {
      findings.push(makeFinding(
        'skill-oversized-monolith',
        relLabel,
        1,
        `正文共 ${bodyLines} 行（${bodyBytes} 字节），超过建议上限且未建 references/ 按需拆分`
      ));
    }

    // 规则 6: 强硬指令词密度
    const maskedBody = maskFencedCodeBlocks(bodyText);
    const impMatches = maskedBody.match(IMPERATIVE_RE) || [];
    if (bodyLines >= 40 && impMatches.length >= 15) {
      const per100 = (impMatches.length / bodyLines) * 100;
      if (per100 > 15) {
        findings.push(makeFinding(
          'skill-imperative-bloat',
          relLabel,
          1,
          `强硬指令词出现 ${impMatches.length} 次（约 ${per100.toFixed(1)} 次/百行），存在指令脱敏风险`
        ));
      }
    }

    // 规则 8: 未登记分发清单（仅针对主扫描目标且开启 --check-manifest）
    if (checkManifest && !draftFlag && !isUnderInternalAgentSkills(absPath)) {
      if (registeredTianGongPaths.size > 0) {
        const realKey = resolveRealKey(absPath);
        if (!registeredTianGongPaths.has(realKey)) {
          findings.push(makeFinding(
            'skill-unregistered-asset',
            relLabel,
            1,
            '该 SKILL.md 未在 src/core/release-package.mjs 的 DEPLOY_FILES 中登记'
          ));
        }
      }
    }
  }

  // 规则 7: 跨来源同名撞车与触发词高重叠
  for (let i = 0; i < parsedList.length; i += 1) {
    for (let j = i + 1; j < parsedList.length; j += 1) {
      const a = parsedList[i];
      const b = parsedList[j];
      // 如果两边全是 compare 来源则跳过
      if (a.isCompare && b.isCompare) continue;

      if (a.name && b.name && a.name.toLowerCase() === b.name.toLowerCase()) {
        findings.push(makeFinding(
          'skill-name-or-trigger-collision',
          a.file,
          1,
          `技能名 "${a.name}" 与另一处技能完全同名撞车：${b.file}`,
          { severity: 'high' }
        ));
        continue;
      }

      if (a.tokens.size < 6 || b.tokens.size < 6) continue;
      if (mentionsOtherSkill(a.description, b.name) || mentionsOtherSkill(b.description, a.name)) continue;

      let inter = 0;
      const shared = [];
      for (const t of a.tokens) {
        if (b.tokens.has(t)) {
          inter += 1;
          if (shared.length < 6) shared.push(t);
        }
      }
      if (inter < 5) continue;
      const union = a.tokens.size + b.tokens.size - inter;
      const jaccard = union > 0 ? inter / union : 0;
      const minSize = Math.min(a.tokens.size, b.tokens.size);
      const overlapCoeff = minSize > 0 ? inter / minSize : 0;

      if (jaccard >= 0.45 || (overlapCoeff >= 0.65 && inter >= 6)) {
        findings.push(makeFinding(
          'skill-name-or-trigger-collision',
          a.file,
          1,
          `与技能 "${b.name}" (${b.file}) 的触发描述重叠度偏高（Jaccard ${(jaccard * 100).toFixed(0)}%，共享词：${shared.join('、')}）`,
          { severity: 'medium' }
        ));
      }
    }
  }

  // 汇总统计
  const summary = {
    total: findings.length,
    high: 0,
    medium: 0,
    low: 0,
    byRule: {}
  };
  for (const f of findings) {
    if (f.severity === 'high') summary.high += 1;
    else if (f.severity === 'medium') summary.medium += 1;
    else summary.low += 1;
    summary.byRule[f.ruleId] = (summary.byRule[f.ruleId] || 0) + 1;
  }

  return {
    scannedSkills: metrics.filter((m) => !m.isCompare).map((m) => m.file),
    comparedSkills: metrics.filter((m) => m.isCompare).map((m) => m.file),
    findings,
    summary,
    metrics
  };
}

/**
 * 格式化技能体检文本输出（高危免截断置顶 + 尾部去重 keepWhen/dropWhen 复核准则）
 */
export function formatSkillAuditFindings(result, opts = {}) {
  const maxItems = normalizePositiveInt(opts.maxItems, DEFAULT_MAX_FORMAT_ITEMS);
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const scannedCount = Array.isArray(result?.scannedSkills) ? result.scannedSkills.length : 0;
  const comparedCount = Array.isArray(result?.comparedSkills) ? result.comparedSkills.length : 0;

  if (findings.length === 0) {
    const cmpSuffix = comparedCount > 0 ? `（并跨库对照 ${comparedCount} 个技能）` : '';
    return `技能静态体检通过：共扫描 ${scannedCount} 个技能${cmpSuffix}，未发现违规项。`;
  }

  const high = findings.filter((f) => f.severity === 'high');
  const med = findings.filter((f) => f.severity === 'medium');
  const low = findings.filter((f) => f.severity === 'low');
  const nonHigh = [...med, ...low];

  const selected = [];
  for (const h of high) selected.push(h);
  const remainingSlots = Math.max(0, maxItems - selected.length);
  for (let i = 0; i < Math.min(remainingSlots, nonHigh.length); i += 1) {
    selected.push(nonHigh[i]);
  }
  const omittedCount = findings.length - selected.length;

  const lines = [
    `技能静态体检发现 ${findings.length} 项线索（高危 ${high.length} / 中危 ${med.length} / 低危 ${low.length}；扫描 ${scannedCount} 个技能${comparedCount > 0 ? `，跨库对照 ${comparedCount} 个` : ''}）：`
  ];

  for (const item of selected) {
    const sev = String(item.severity || 'medium').toUpperCase();
    const msg = auditDisplayText(item.message, { singleLine: true });
    const hint = auditDisplayText(item.hint, { singleLine: true });
    lines.push(`- [${sev}] ${item.file}:${item.line} (${item.ruleId}) ${msg}${hint ? `；建议：${hint}` : ''}`);
  }

  if (omittedCount > 0) {
    lines.push(`... 其余 ${omittedCount} 项中低危线索已省略（全部 ${high.length} 项高危已免截断置顶；调大 --max-items 或用 --json 查看全量）。`);
  }

  // 尾部去重输出命中规则的 keepWhen / dropWhen 复核契约
  const hitRuleIds = [...new Set(selected.map((f) => f.ruleId))];
  if (hitRuleIds.length > 0) {
    lines.push('', '复核准则（先剔除误报再修复，严禁为凑 0 告警破坏安全文案）：');
    for (const rid of hitRuleIds) {
      const meta = RULE_META_MAP.get(rid);
      if (!meta) continue;
      lines.push(`* ${rid}`);
      if (meta.keepWhen?.length) lines.push(`  - 保留条件 (keepWhen)：${meta.keepWhen.join('；')}`);
      if (meta.dropWhen?.length) lines.push(`  - 误报排除 (dropWhen)：${meta.dropWhen.join('；')}`);
    }
  }

  return lines.join('\n');
}
