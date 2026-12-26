/**
 * 天工（TianGong）个人全局常驻规则与环境文档膨胀体检引擎（零第三方依赖、全链路 Fail-Open）
 *
 * 职责：
 * 1. 从指定宿主全局规则入口出发，递归展开 @[标题](路径) 与 Claude 风格独立行 @路径 引用，
 *    统计真实常驻总文件数、总行数与总 UTF-8 字节数（对照 12KB / 16KB / 22KB 三级阈值）；
 * 2. 检出当前宿主常驻规则中混入的跨宿主无效工具/环境条款；
 * 3. 发现常驻规则中提及但尚未纳入天工个人文档节级索引的超长参考档案（>=150 行或 >=10KB）；
 * 4. 汇总已挂载个人规则/环境索引健康状态，产出结构化报告与可读体检账单（只读，绝不改写手写文件）。
 */

import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import {
  expandPersonalDocPath,
  loadPersonalDocsIndex,
  resolveCurrentRuntimeHost
} from './personal-docs.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { iterateRuleReferences, resolveRuleReference } from './resident-rules.mjs';
import {
  MAX_HOST_RULE_BYTES,
  TIANGONG_RULES_REL,
  readRuleFile,
  residentPathKey
} from './rule-file.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';

export const PERSONAL_RULE_SOFT_WARN_BYTES = 12 * 1024;
export const PERSONAL_RULE_HIGH_WARN_BYTES = 16 * 1024;
export const PERSONAL_RULE_CRITICAL_BYTES = 22 * 1024;
export const PERSONAL_RULE_TRUNCATION_LIMIT_BYTES = 24 * 1024;
export const LARGE_UNINDEXED_DOC_MIN_LINES = 150;
export const LARGE_UNINDEXED_DOC_MIN_BYTES = 10 * 1024;

const MAX_EXPAND_DEPTH = 3;
const MAX_EXPAND_FILES = 32;
const MAX_NODE_FILE_BYTES = 512 * 1024;

const CROSS_HOST_PATTERNS = Object.freeze({
  antigravity: [
    { id: 'claude_start_session', label: 'Claude start_session 工具约定', re: /\bstart_session\b/ },
    { id: 'claude_update_plan', label: 'Claude update_plan / wrap_up 约定', re: /\b(?:update_plan|wrap_up)\b/ },
    { id: 'claude_tools', label: 'Claude 专属工具词', re: /\b(?:SendUserFile|AskUserQuestion)\b/ },
    { id: 'claude_grep_args', label: 'Claude Grep 参数约定', re: /\bGrep\b[^\r\n]{0,40}(?:output_mode|ripgrep|glob)/i },
    { id: 'claude_git_bash', label: 'Claude Git Bash 路径/heredoc 避坑', re: /(?:Git Bash[^\r\n]{0,30}(?:\/tmp|pwd -W|反斜杠)|不在\s*bash\s*里写\s*heredoc|<<'EOF')/i }
  ],
  claude: [
    { id: 'ag_subagent', label: 'Antigravity invoke_subagent / swarm 约定', re: /\b(?:invoke_subagent|manage_subagents)\b/ },
    { id: 'ag_fast', label: 'Antigravity agy-fast 路由约定', re: /\bagy-fast\b/i },
    { id: 'ag_tools', label: 'Antigravity 原生工具参数约定', re: /\b(?:WaitMsBeforeAsync|update_steps|run_command)\b/ }
  ],
  codex: [
    { id: 'claude_start_session', label: 'Claude start_session 工具约定', re: /\bstart_session\b/ },
    { id: 'claude_update_plan', label: 'Claude update_plan / wrap_up 约定', re: /\b(?:update_plan|wrap_up)\b/ },
    { id: 'ag_subagent', label: 'Antigravity invoke_subagent 约定', re: /\binvoke_subagent\b/ }
  ],
  dsh: [
    { id: 'claude_start_session', label: 'Claude start_session 工具约定', re: /\bstart_session\b/ },
    { id: 'ag_subagent', label: 'Antigravity invoke_subagent 约定', re: /\binvoke_subagent\b/ }
  ]
});

const IGNORE_OVERRIDE_LINE_RE = /(?:仅适用于\s*Claude|自动忽略|忽略.*Claude|与\s*Antigravity\s*运行环境冲突)/i;

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function toDisplayPath(absPath, homeDir = homedir()) {
  const norm = normalizeSlashes(absPath);
  const homeNorm = normalizeSlashes(resolve(homeDir)).replace(/\/+$/, '');
  const cmpNorm = process.platform === 'win32' ? norm.toLowerCase() : norm;
  const cmpHome = process.platform === 'win32' ? homeNorm.toLowerCase() : homeNorm;
  if (cmpNorm === cmpHome) return '~';
  if (cmpNorm.startsWith(`${cmpHome}/`)) return `~${norm.slice(homeNorm.length)}`;
  return norm;
}

/**
 * 解析各宿主全局规则入口路径（支持测试环境通过 opts 完整隔离）
 */
export function resolveHostGlobalRuleEntries(host = 'antigravity', opts = {}) {
  const homeDir = opts.homeDir || homedir();
  const agConfigRoot = opts.agConfigRoot || join(homeDir, '.gemini', 'config');
  const claudeConfigDir = opts.claudeConfigDir || join(homeDir, '.claude');
  const codexConfigDir = opts.codexConfigDir || join(homeDir, '.codex');
  const h = String(host || 'antigravity').toLowerCase();

  if (h === 'claude') {
    return [join(claudeConfigDir, 'CLAUDE.md')];
  }
  if (h === 'codex') {
    return [join(codexConfigDir, 'AGENTS.md')];
  }
  // 默认 Antigravity：优先 ~/.gemini/config/AGENTS.md，若存在 ~/.gemini/GEMINI.md 一并检查
  const list = [join(agConfigRoot, 'AGENTS.md')];
  const legacyGemini = join(homeDir, '.gemini', 'GEMINI.md');
  if (lstatSync(legacyGemini, { throwIfNoEntry: false })?.isFile()) {
    list.push(legacyGemini);
  }
  return list;
}

function* iterateClaudeBareImports(lines, baseDir, homeDir) {
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = String(lines[i] || '');
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith('@') || trimmed.startsWith('@[')) continue;
    // 仅识别独立行 @相对路径.md / @~/路径.md / @盘符绝对路径.md
    const m = /^@((?:~[\\/]|[./\\]+|[A-Za-z]:[\\/])[^\s"'`<>|]+\.md)$/i.exec(trimmed);
    if (!m) continue;
    const raw = m[1];
    let target = '';
    if (/^~[\\/]/.test(raw)) target = join(homeDir, raw.slice(2));
    else if (isAbsolute(raw)) target = resolve(raw);
    else target = resolve(baseDir || '.', raw);
    if (target) yield { path: target, index: i, syntax: 'claude_import' };
  }
}

function extractReferencedLocalMdPaths(text, baseDir, homeDir) {
  const out = [];
  const seen = new Set();
  const addCandidate = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^['"`(<[]+|['"`>)\],。；;，:：]+$/g, '');
    if (!cleaned || !/\.md$/i.test(cleaned)) return;
    if (/^(?:https?|mailto|file):/i.test(cleaned)) return;
    let abs = '';
    if (/^~[\\/]/.test(cleaned)) abs = expandPersonalDocPath(cleaned, homeDir);
    else if (isAbsolute(cleaned)) abs = expandPersonalDocPath(cleaned, homeDir);
    else if (/^\.{1,2}[\\/]/.test(cleaned)) abs = expandPersonalDocPath(resolve(baseDir || '.', cleaned), homeDir);
    if (!abs) return;
    const k = residentPathKey(abs);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(abs);
  };

  // 反引号或裸路径中的 ~/.xxx/.../*.md 或盘符绝对路径 *.md
  for (const m of String(text || '').matchAll(/`([^`\r\n]{3,180}\.md)`/gi)) {
    addCandidate(m[1]);
  }
  for (const m of String(text || '').matchAll(/(?:~[\\/][^\s"'`<>|()[\]（）【】，。；;]+\.md|[A-Za-z]:[\\/][^\s"'`<>|()[\]（）【】，。；;]+\.md)/gi)) {
    addCandidate(m[0]);
  }
  return out;
}

function detectCrossHostIssuesInText(text, host, filePath, homeDir) {
  const patterns = CROSS_HOST_PATTERNS[host] || [];
  if (patterns.length === 0 || !text) return [];
  const lines = text.split(/\r\n?|\n/);
  const found = new Map();
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (IGNORE_OVERRIDE_LINE_RE.test(line)) continue;
    for (const pat of patterns) {
      if (found.has(pat.id)) continue;
      if (pat.re.test(line)) {
        found.set(pat.id, {
          id: pat.id,
          label: pat.label,
          filePath,
          displayPath: toDisplayPath(filePath, homeDir),
          line: i + 1
        });
      }
    }
  }
  return Array.from(found.values());
}

/**
 * 执行一次完整的个人全局常驻规则与环境文档只读体检
 */
export function auditPersonalRules(opts = {}) {
  const host = opts.host && opts.host !== 'auto'
    ? resolveCurrentRuntimeHost({ host: opts.host })
    : resolveCurrentRuntimeHost(opts);
  const homeDir = opts.homeDir || homedir();
  const tiangongHome = resolveTiangongHomeForData(opts);
  const tiangongGlobalRuleKey = residentPathKey(join(tiangongHome, TIANGONG_RULES_REL));
  const entryPaths = Array.isArray(opts.entryPaths) && opts.entryPaths.length > 0
    ? opts.entryPaths
    : resolveHostGlobalRuleEntries(host, opts);

  const visited = new Set();
  const nodes = [];
  const crossHostIssues = [];
  const candidateDocs = new Map();
  let totalExpandedBytes = 0;
  let totalExpandedLines = 0;

  const queue = [];
  for (const p of entryPaths) {
    const abs = expandPersonalDocPath(p, homeDir) || resolve(p);
    const key = residentPathKey(abs);
    if (!key || visited.has(key)) continue;
    visited.add(key);
    queue.push({ path: abs, depth: 0, via: 'entry' });
  }

  while (queue.length > 0 && nodes.length < MAX_EXPAND_FILES) {
    const item = queue.shift();
    const key = residentPathKey(item.path);
    const isManaged = key === tiangongGlobalRuleKey;
    const read = readRuleFile(item.path, isManaged ? MAX_HOST_RULE_BYTES : MAX_NODE_FILE_BYTES);
    if (!read.exists) {
      nodes.push({
        path: item.path,
        displayPath: toDisplayPath(item.path, homeDir),
        depth: item.depth,
        via: item.via,
        exists: false,
        lines: 0,
        bytes: 0,
        isTiangongManaged: isManaged
      });
      continue;
    }
    if (read.text === null) {
      nodes.push({
        path: item.path,
        displayPath: toDisplayPath(item.path, homeDir),
        depth: item.depth,
        via: item.via,
        exists: true,
        unreadable: true,
        lines: 0,
        bytes: read.buf?.length || 0,
        isTiangongManaged: isManaged
      });
      continue;
    }

    const bytes = Buffer.byteLength(read.text, 'utf8');
    const linesArr = read.text.split(/\r\n?|\n/);
    const lines = read.text.trim() ? linesArr.length : 0;
    totalExpandedBytes += bytes;
    totalExpandedLines += lines;

    nodes.push({
      path: item.path,
      displayPath: toDisplayPath(item.path, homeDir),
      depth: item.depth,
      via: item.via,
      exists: true,
      lines,
      bytes,
      isTiangongManaged: isManaged
    });

    if (!isManaged) {
      crossHostIssues.push(...detectCrossHostIssuesInText(read.text, host, item.path, homeDir));
    }

    // 收集正文里指向的本地 .md 参考文档
    for (const refDoc of extractReferencedLocalMdPaths(read.text, dirname(item.path), homeDir)) {
      const rk = residentPathKey(refDoc);
      if (rk && !candidateDocs.has(rk)) candidateDocs.set(rk, refDoc);
    }

    if (item.depth >= MAX_EXPAND_DEPTH) continue;
    const refs = [];
    if (read.text.includes('@[')) {
      for (const r of iterateRuleReferences(linesArr, dirname(item.path), join(tiangongHome, TIANGONG_RULES_REL))) {
        refs.push({ path: r.path, via: 'at_markdown_link' });
      }
    }
    for (const r of iterateClaudeBareImports(linesArr, dirname(item.path), homeDir)) {
      refs.push({ path: r.path, via: r.syntax });
    }
    for (const ref of refs) {
      const refAbs = resolveRuleReference(ref.path, dirname(item.path)) || resolve(ref.path);
      const rk = residentPathKey(refAbs);
      if (!rk || visited.has(rk)) continue;
      visited.add(rk);
      queue.push({ path: refAbs, depth: item.depth + 1, via: ref.via });
    }
  }

  // 加载当前个人文档节级索引状态，核对未索引巨石文档
  const personalIndex = loadPersonalDocsIndex({ ...opts, host });
  const indexedFileKeys = new Set(personalIndex.files.map((f) => f.key));
  const expandedFileKeys = new Set(nodes.filter((n) => n.exists).map((n) => residentPathKey(n.path)));
  const unindexedLargeDocs = [];

  for (const [rk, docPath] of candidateDocs.entries()) {
    if (expandedFileKeys.has(rk) || indexedFileKeys.has(rk)) continue;
    const read = readRuleFile(docPath, MAX_NODE_FILE_BYTES);
    if (!read.exists || read.text === null) continue;
    const bytes = Buffer.byteLength(read.text, 'utf8');
    const lines = read.text.split(/\r\n?|\n/).length;
    if (lines >= LARGE_UNINDEXED_DOC_MIN_LINES || bytes >= LARGE_UNINDEXED_DOC_MIN_BYTES) {
      unindexedLargeDocs.push({
        path: docPath,
        displayPath: toDisplayPath(docPath, homeDir),
        lines,
        bytes
      });
    }
  }

  let status = 'healthy';
  if (totalExpandedBytes >= PERSONAL_RULE_CRITICAL_BYTES) {
    status = 'critical';
  } else if (
    totalExpandedBytes >= PERSONAL_RULE_SOFT_WARN_BYTES ||
    crossHostIssues.length > 0 ||
    unindexedLargeDocs.length > 0
  ) {
    status = 'warn';
  }

  const shouldSuggestTidy = (
    totalExpandedBytes >= PERSONAL_RULE_HIGH_WARN_BYTES ||
    crossHostIssues.length > 0 ||
    unindexedLargeDocs.length > 0
  );

  const suggestions = [];
  if (totalExpandedBytes >= PERSONAL_RULE_CRITICAL_BYTES) {
    suggestions.push(`常驻规则展开后已达 ${(totalExpandedBytes / 1024).toFixed(1)} KB（逼近 24 KB 截断线），建议立即拆分为极简通用核 + 情景规则分片`);
  } else if (totalExpandedBytes >= PERSONAL_RULE_SOFT_WARN_BYTES) {
    suggestions.push(`常驻规则展开后为 ${(totalExpandedBytes / 1024).toFixed(1)} KB（${totalExpandedLines} 行），可将低频领域规范下沉到天工个人规则索引`);
  }
  if (crossHostIssues.length > 0) {
    suggestions.push(`检测到 ${crossHostIssues.length} 处非 ${host} 宿主专属条款进入常驻前缀，建议将通用核与宿主薄适配物理隔离`);
  }
  if (unindexedLargeDocs.length > 0) {
    suggestions.push(`发现 ${unindexedLargeDocs.length} 份超长本地参考文档尚未接入节级索引，建议以 pointer 指针模式登记进天工个人文档索引`);
  }

  return {
    host,
    status,
    shouldSuggestTidy,
    thresholds: {
      softWarnBytes: PERSONAL_RULE_SOFT_WARN_BYTES,
      highWarnBytes: PERSONAL_RULE_HIGH_WARN_BYTES,
      criticalBytes: PERSONAL_RULE_CRITICAL_BYTES,
      truncationLimitBytes: PERSONAL_RULE_TRUNCATION_LIMIT_BYTES
    },
    summary: {
      expandedFiles: nodes.filter((n) => n.exists).length,
      totalExpandedLines,
      totalExpandedBytes,
      crossHostIssueCount: crossHostIssues.length,
      unindexedLargeDocCount: unindexedLargeDocs.length
    },
    nodes,
    crossHostIssues,
    unindexedLargeDocs,
    personalDocs: {
      enabled: personalIndex.enabled,
      defaultDir: toDisplayPath(personalIndex.defaultDir, homeDir),
      fileCount: personalIndex.stats.fileCount,
      sectionCount: personalIndex.stats.sectionCount,
      pointerCount: personalIndex.stats.pointerCount,
      contentCount: personalIndex.stats.contentCount,
      configuredSources: personalIndex.configuredSources.map((s) => ({
        path: s.path,
        displayPath: toDisplayPath(s.resolvedPath, homeDir),
        mode: s.mode,
        sensitive: s.sensitive,
        enabled: s.enabled,
        exists: s.exists,
        label: s.label,
        hosts: s.hosts
      }))
    },
    suggestions
  };
}

/**
 * 格式化可读文本体检报告（跨宿主通用文案，不含任何宿主专属禁用词）
 */
export function formatPersonalRulesAuditText(report) {
  const r = report || {};
  const kb = (Number(r.summary?.totalExpandedBytes || 0) / 1024).toFixed(1);
  const statusLabel = r.status === 'critical' ? '严重预警（逼近截断线）' : (r.status === 'warn' ? '建议瘦身' : '健康');
  const lines = [
    `【天工个人规则与环境文档体检】宿主：${r.host || 'antigravity'} | 状态：${statusLabel}`,
    `真实常驻展开：${r.summary?.expandedFiles || 0} 个文件 / ${r.summary?.totalExpandedLines || 0} 行 / ${kb} KB（警戒 16 KB，截断线 24 KB）`
  ];

  const existingNodes = (r.nodes || []).filter((n) => n.exists);
  if (existingNodes.length > 0) {
    lines.push('', '常驻展开明细：');
    for (const n of existingNodes) {
      const indent = '  '.repeat(Math.min(3, Number(n.depth) || 0));
      const tag = n.isTiangongManaged ? ' [天工受管]' : '';
      lines.push(`${indent}- ${redactCredentialText(n.displayPath)}${tag}：${n.lines} 行 / ${(n.bytes / 1024).toFixed(1)} KB`);
    }
  }

  if (Array.isArray(r.crossHostIssues) && r.crossHostIssues.length > 0) {
    lines.push('', `跨宿主无效条款（${r.crossHostIssues.length} 处）：`);
    for (const issue of r.crossHostIssues) {
      lines.push(`- ${redactCredentialText(issue.displayPath)}:${issue.line} — ${issue.label}`);
    }
  }

  if (Array.isArray(r.unindexedLargeDocs) && r.unindexedLargeDocs.length > 0) {
    lines.push('', `未接入节级索引的超长参考文档（${r.unindexedLargeDocs.length} 份）：`);
    for (const doc of r.unindexedLargeDocs) {
      lines.push(`- ${redactCredentialText(doc.displayPath)}：${doc.lines} 行 / ${(doc.bytes / 1024).toFixed(1)} KB（建议按 pointer 模式挂接节级索引）`);
    }
  }

  const pd = r.personalDocs || {};
  lines.push(
    '',
    `天工个人文档节级索引：${pd.enabled ? '已启用' : '已关闭'} | 文件 ${pd.fileCount || 0} 份 / 节 ${pd.sectionCount || 0} 个（正文 ${pd.contentCount || 0}，指针 ${pd.pointerCount || 0}）`
  );
  if (Array.isArray(pd.configuredSources) && pd.configuredSources.length > 0) {
    for (const s of pd.configuredSources) {
      const state = !s.enabled ? '已停用' : (s.exists ? '正常' : '路径不存在');
      lines.push(`- 外部源 ${redactCredentialText(s.displayPath)}（mode=${s.mode}${s.sensitive ? ', sensitive' : ''}, ${state}）`);
    }
  }

  if (Array.isArray(r.suggestions) && r.suggestions.length > 0) {
    lines.push('', '优化建议：');
    for (const tip of r.suggestions) {
      lines.push(`- ${tip}`);
    }
  }

  return lines.join('\n');
}
