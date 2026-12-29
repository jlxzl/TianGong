/**
 * 天工（TianGong）统一知识资产确定性体检引擎（全局 + 项目双作用域，零第三方依赖、纯只读 Fail-Open）
 *
 * 覆盖对象：
 * 1. 全局：天工原生记忆 + 全部外部导入记忆（含已删源/零使用/高误送）+ ~/.tiangong/personal/* + 宿主/受管规则膨胀 + 天工技能库静态健康
 * 2. 项目：项目规则（AGENTS.md / CLAUDE.md / .agents/rules/*）+ .tiangong/* + 当前项目记忆 + docs/ 死链与未索引大文档 + CodeGraph 实测触发率
 * 3. 记忆 6 桶硬筛（A 硬异常 / B 路径锚点失效 / C 长期僵尸 / D 跨层重复 / E 到期高龄 / F 健康活跃）
 */

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { detectCodegraphWorkspace } from './codegraph-detect.mjs';
import { preflightInbox } from './evolution-engine.mjs';
import { EVOLVE_MEMORY_EVENT_SQL, listInboxProposals, listProjectMemories, listRecordedWorkspaceMetas, openEvolutionDb } from './evolution-store.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { isRelativeTriggerPath } from './memory-routing.mjs';
import { discoverProjectDocFiles, loadPersonalDocsIndex } from './personal-docs.mjs';
import { auditPersonalRules } from './personal-rules-audit.mjs';
import { redactCredentialsDeep, redactCredentialText } from './privacy-redact.mjs';
import {
  TEMPLATE_DOC_BASENAMES,
  findBrokenRepoPaths,
  inspectProjectStructure,
  readPolicyDeadLinkIgnore,
  readProjectSyncWatermark,
  runProjectSync
} from './project-context-ops.mjs';
import { getSkillLibraryDir } from './skill-library.mjs';
import { auditSkillPaths } from './skill-static-audit.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

const DAY_MS = 86_400_000;
const PROJECT_RULE_WARN_BYTES = 12 * 1024;
const PROJECT_RULE_CRITICAL_BYTES = 22 * 1024;
const LARGE_PROJECT_DOC_LINES = 120;
const LARGE_PROJECT_DOC_BYTES = 8 * 1024;
const OLD_DOC_DAYS = 90;
const MAX_DOCS_AUDIT_FILES = 150;
const MAX_TRANSCRIPT_SAMPLE = 120;
const MAX_FULL_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_HEAD_BYTES = 256 * 1024;
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;
const ARCHIVE_DOC_PATH_RE = /(?:^|\/)(?:archive|archives|archived|old|legacy|deprecated|plans|superpowers|draft|drafts|tmp|temp|history|backup|backups|release-notes|release_notes|changelogs)(?:\/|$)/i;
const BROAD_KEYWORD_TRIGGERS = new Set([
  'main', 'master', 'release', 'origin', 'upstream', 'version',
  'cd', 'off', 'on', 'enabled', 'disabled', 'model', 'base_url', 'api_key', 'esbuild'
]);
const SLUG_TITLE_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i;
const WIKI_LINK_RE = /\[\[([^\]\r\n]{2,120})\]\]/g;

function readBoundedTranscriptSample(filePath, fileSize) {
  if (fileSize <= MAX_FULL_TRANSCRIPT_BYTES) {
    return readFileSync(filePath, 'utf8');
  }
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const headBuf = Buffer.alloc(Math.min(TRANSCRIPT_HEAD_BYTES, fileSize));
    const headRead = readSync(fd, headBuf, 0, headBuf.length, 0);
    const tailLen = Math.min(TRANSCRIPT_TAIL_BYTES, Math.max(0, fileSize - headRead));
    const tailBuf = Buffer.alloc(tailLen);
    const tailStart = Math.max(headRead, fileSize - tailLen);
    const tailRead = tailLen > 0 ? readSync(fd, tailBuf, 0, tailLen, tailStart) : 0;
    return `${headBuf.subarray(0, headRead).toString('utf8')}\n${tailBuf.subarray(0, tailRead).toString('utf8')}`;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function bigramSet(text) {
  const s = String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const chars = Array.from(s);
  const out = new Set();
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  if (chars.length === 1) out.add(chars[0]);
  return out;
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function isInsideRoot(rootDir, absPath) {
  const rel = relative(rootDir, absPath);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function resolveWorkspaceCtx(workspaceRoot) {
  const raw = String(workspaceRoot || '').trim();
  if (!raw) return null;
  try {
    const normRoot = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
    if (!normRoot) return null;
    return { normRoot, wsHash: computeWorkspaceHash(normRoot), name: basename(normRoot) || 'project' };
  } catch {
    return null;
  }
}

function buildWorkspaceRootMap(resolvedDataDir, wsCtx = null) {
  const wsRootByHash = new Map();
  try {
    for (const meta of listRecordedWorkspaceMetas({ dataDir: resolvedDataDir })) {
      if (meta?.workspaceHash && meta?.workspaceRoot) wsRootByHash.set(meta.workspaceHash, meta.workspaceRoot);
    }
  } catch { /* ignore */ }
  if (wsCtx) wsRootByHash.set(wsCtx.wsHash, wsCtx.normRoot);
  return wsRootByHash;
}

function classifyInboxSource(proposal) {
  const ev = proposal?.evidence || {};
  const src = String(ev.source || '').trim();
  if (src === 'correction_fallback') return 'correction_fallback';
  if (src === 'evolve_report') {
    const kind = String(ev.sourceKind || '').trim();
    return kind ? `evolve_${kind}` : 'evolve_semantic';
  }
  if (src === 'memory_health') return 'memory_health';
  if (src === 'engineering_experience') return 'engineering_experience';
  if (src === 'manual_memory_change' || src === 'memory_mcp') return 'manual_memory';
  if (proposal?.targetKind === 'tiangong_calibration') return 'calibration';
  return src || 'other';
}

function extractInboxSummary(proposal) {
  const ev = proposal?.evidence || {};
  const draft = proposal?.draftPayload || {};
  let raw = '';
  if (Array.isArray(ev.quotes) && ev.quotes.length > 0) {
    raw = ev.quotes.map((q) => String(q || '').trim()).filter(Boolean).join('；');
  }
  if (!raw) {
    if (typeof draft.guidance === 'string' && draft.guidance.trim()) raw = draft.guidance;
    else if (typeof draft.body === 'string' && draft.body.trim()) raw = draft.body;
    else if (typeof draft.text === 'string' && draft.text.trim()) raw = draft.text;
    else if (typeof draft.item === 'string' && draft.item.trim()) raw = draft.item;
    else if (typeof draft.settingPath === 'string' && draft.settingPath.trim()) {
      raw = `${draft.settingPath}: ${JSON.stringify(draft.currentValue)} -> ${JSON.stringify(draft.suggestedValue)}`;
    } else if (typeof draft.reason === 'string' && draft.reason.trim()) raw = draft.reason;
    else if (typeof proposal?.rationale === 'string' && proposal.rationale.trim()) raw = proposal.rationale;
  }
  const compact = redactCredentialText(String(raw || '').replace(/\s+/g, ' ').trim());
  return compact.length > 200 ? `${compact.slice(0, 200)}…` : compact;
}

function isFallbackDraftNeedsRewrite(proposal) {
  if (proposal?.evidence?.source !== 'correction_fallback') return false;
  const draft = proposal?.draftPayload || {};
  const how = String(draft.howToApply || '').trim();
  const guidance = String(draft.guidance || '').trim();
  return !how || how.includes('待补充') || guidance.startsWith('用户原话：');
}

/**
 * 盘点演进收件箱全部 pending 提案（含只读证据预检与跨工作区视野提示）
 */
export function auditEvolutionInbox({
  workspaceRoot = '',
  scope = 'all',
  dataDir,
  pluginRoot = '',
  currentPluginVersion = '',
  now = Date.now()
} = {}) {
  const empty = {
    totalPending: 0,
    inScopeCount: 0,
    otherProjectsCount: 0,
    bySource: {},
    byTargetKind: {},
    items: [],
    otherProjects: []
  };
  const resolvedDataDir = resolvePluginDataDir({ dataDir });
  const wsCtx = workspaceRoot ? resolveWorkspaceCtx(workspaceRoot) : null;
  const nowMs = Number(now || Date.now());
  const allPending = listInboxProposals({ dataDir: resolvedDataDir, status: 'pending' });
  if (!allPending.length) return empty;

  const wsRootByHash = buildWorkspaceRootMap(resolvedDataDir, wsCtx);
  const preflightMap = preflightInbox(allPending, {
    dataDir: resolvedDataDir,
    pluginRoot,
    currentPluginVersion,
    now: nowMs
  });

  // 预加载 memory_update 指向的记忆，避免硬档 T3/T4 提案被误标为可直接采纳
  const targetMemIds = [];
  for (const p of allPending) {
    if (p.targetKind === 'memory_update') {
      const mid = Math.trunc(Number(p.draftPayload?.memoryId));
      if (Number.isInteger(mid) && mid > 0) targetMemIds.push(mid);
    }
  }
  const targetMemById = new Map();
  if (targetMemIds.length > 0) {
    for (const m of listProjectMemories({ dataDir: resolvedDataDir, ids: [...new Set(targetMemIds)] })) {
      targetMemById.set(Number(m.id), m);
    }
  }

  for (const p of allPending) {
    const wsHash = String(p.workspaceHash || '');
    const targetKind = String(p.targetKind || '');
    const source = classifyInboxSource(p);
    empty.bySource[source] = (empty.bySource[source] || 0) + 1;
    empty.byTargetKind[targetKind] = (empty.byTargetKind[targetKind] || 0) + 1;

    const pf = preflightMap.get(p.id) || { state: 'unavailable', message: '暂时无法核验' };
    const needsRewrite = isFallbackDraftNeedsRewrite(p);
    let hitsHardTierUpdate = false;
    if (targetKind === 'memory_update') {
      const mid = Math.trunc(Number(p.draftPayload?.memoryId));
      const targetMem = targetMemById.get(mid);
      const patchKeys = Object.keys(p.draftPayload?.patch || {});
      const isForget = p.draftPayload?.action === 'forget';
      const metadataOnly = !isForget && patchKeys.length > 0 && patchKeys.every((k) => k === 'pinned' || k === 'duplicateOf');
      if (targetMem && (targetMem.tier === 'T3' || targetMem.tier === 'T4') && !metadataOnly) {
        hitsHardTierUpdate = true;
      }
    }
    const panelApprovalRequired = targetKind === 'rule_patch' || targetKind === 'tier_change' || hitsHardTierUpdate;

    let suggestedAction = 'review_to_approve_or_reject';
    if (source === 'engineering_experience' || pf.state === 'stale' || pf.state === 'superseded') {
      suggestedAction = 'reject_stale';
    } else if (panelApprovalRequired) {
      suggestedAction = 'review_in_panel_or_reject';
    } else if (needsRewrite) {
      suggestedAction = 'reject_or_rewrite';
    }

    const isCurrentWorkspace = Boolean(wsCtx && wsHash === wsCtx.wsHash);
    const isGlobal = !wsHash || ['memory_global', 'memory_stack', 'tiangong_calibration'].includes(targetKind);
    const entry = {
      id: Number(p.id),
      workspaceHash: wsHash,
      workspaceRoot: wsHash
        ? redactCredentialText(wsRootByHash.get(wsHash) || `project:${wsHash.slice(0, 8)}`)
        : '全局 (global)',
      isCurrentWorkspace,
      isGlobal,
      targetKind,
      source,
      title: redactCredentialText(String(p.title || '')),
      rationale: redactCredentialText(String(p.rationale || '')).slice(0, 200),
      summary: extractInboxSummary(p),
      needsRewrite,
      panelApprovalRequired,
      createdMs: Number(p.createdMs || 0),
      ageDays: p.createdMs > 0 ? Math.max(0, Math.floor((nowMs - Number(p.createdMs)) / DAY_MS)) : 0,
      preflight: {
        state: String(pf.state || 'unavailable'),
        message: redactCredentialText(String(pf.message || '')),
        ...(pf.route ? { route: pf.route } : {})
      },
      suggestedAction
    };

    const inScope = scope === 'all'
      ? true
      : (scope === 'global' ? isGlobal : (isCurrentWorkspace || isGlobal));
    if (inScope) empty.items.push(entry);
    else empty.otherProjects.push(entry);
  }

  empty.totalPending = allPending.length;
  empty.inScopeCount = empty.items.length;
  empty.otherProjectsCount = empty.otherProjects.length;
  return empty;
}

/**
 * 统计近期 Antigravity 会话中 CodeGraph 的真实触发率与索引健康度（只读、Fail-Open、不泄正文）
 */
export function collectCodegraphUsageStats(workspaceRoot, opts = {}) {
  const ctx = resolveWorkspaceCtx(workspaceRoot);
  if (!ctx) return { indexed: false, sampled: false, reason: 'no_workspace' };

  const cg = detectCodegraphWorkspace([ctx.normRoot]);
  let dbSizeBytes = 0;
  let dbAgeHours = null;
  const nowMs = Number(opts.now || Date.now());
  if (cg) {
    try {
      const st = statSync(cg.dbPath);
      dbSizeBytes = st.size;
      dbAgeHours = Number(((nowMs - st.mtimeMs) / 3_600_000).toFixed(1));
    } catch { /* ignore */ }
  }

  const appDataDir = opts.appDataDir || join(opts.homeDir || homedir(), '.gemini', 'antigravity');
  const brainDir = opts.brainDir || join(appDataDir, 'brain');
  const sinceDays = Math.max(1, Math.min(180, Math.trunc(Number(opts.sinceDays) || 30)));
  const cutoffMs = nowMs - sinceDays * DAY_MS;

  const base = {
    indexed: Boolean(cg),
    dbSizeBytes,
    dbAgeHours,
    sampled: false,
    sinceDays,
    skippedFiles: 0,
    main: { total: 0, injected: 0, usedCg: 0, triggerRate: null, cgCalls: 0, batchSearchCalls: 0, cgSearchShare: null },
    subagent: { total: 0, injected: 0, usedCg: 0, triggerRate: null, cgCalls: 0, batchSearchCalls: 0, cgSearchShare: null },
    projectMap: {
      main: { total: 0, injected: 0, readMap: 0, readAfterInject: 0, readRate: null, readCalls: 0 },
      subagent: { total: 0, injected: 0, readMap: 0, readAfterInject: 0, readRate: null, readCalls: 0 }
    }
  };

  if (!existsSync(brainDir)) return base;

  let convFiles = [];
  try {
    convFiles = readdirSync(brainDir)
      .map((id) => {
        const tp = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(tp)) return null;
        const st = statSync(tp);
        if (!st.isFile() || st.mtimeMs < cutoffMs || st.size < 1200) return null;
        return { id, tp, mtimeMs: st.mtimeMs, size: st.size };
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_TRANSCRIPT_SAMPLE);
  } catch {
    return base;
  }

  // 辅助读取 evolution.db 的子会话集合，提升主/子会话区分精度
  const subIds = new Set();
  let db = null;
  try {
    db = openEvolutionDb({ dataDir: resolvePluginDataDir({ dataDir: opts.dataDir }), readOnly: true });
    if (db) {
      for (const r of db.prepare('SELECT DISTINCT conversation_id FROM memory_events WHERE is_subsession = 1').all()) {
        if (r.conversation_id) subIds.add(String(r.conversation_id));
      }
    }
  } catch { /* ignore */ } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  const wsNormLow = normalizeSlashes(ctx.normRoot).replace(/\/+$/, '').toLowerCase();
  const wsHashLow = computeWorkspaceHash(ctx.normRoot).toLowerCase();
  const wsWinEscapedLow = wsNormLow.replace(/\//g, '\\\\');
  const wsWinDoubleEscapedLow = wsNormLow.replace(/\//g, '\\\\\\\\');
  const sharedMapAbsLow = `${wsNormLow}/.tiangong/project-map.md`;
  const privateMapSuffixLow = `/${wsHashLow}/project-map.md`;
  const relMapRe = /(?:^|["'\s])(?:\.\/)?\.tiangong\/project-map\.md(?:$|["'\s:#])/;
  base.sampled = true;

  for (const c of convFiles) {
    let raw = '';
    try {
      raw = readBoundedTranscriptSample(c.tp, c.size);
    } catch {
      base.skippedFiles += 1;
      continue;
    }
    const rawLow = raw.toLowerCase();
    // 精确匹配当前工作区绝对路径（兼容正斜杠与 Windows JSON 反斜杠转义，避免用短目录名误匹配跨项目）
    const wsMatch = rawLow.includes(wsNormLow) || rawLow.includes(wsWinEscapedLow) || rawLow.includes(wsWinDoubleEscapedLow);
    if (!wsMatch) continue;

    let isSub = subIds.has(c.id);
    const hasInject = raw.includes('天工 CodeGraph 已索引') || raw.includes('压缩后锚点重注·CodeGraph');
    let hasMapInject = false;
    let cgCalls = 0;
    let batchCalls = 0;
    let readOrEdit = 0;
    let mapReadCalls = 0;
    let checkedFirstUser = false;

    for (const line of raw.split('\n')) {
      if (!line) continue;
      let step;
      try { step = JSON.parse(line); } catch { continue; }
      const stepType = String(step.type || '').toUpperCase();
      if (stepType === 'SYSTEM_MESSAGE') {
        const sysText = String(step.content || step.text || '');
        if (sysText.includes('【天工项目地图 L1】')) hasMapInject = true;
      }
      if (!checkedFirstUser && stepType === 'USER_INPUT') {
        checkedFirstUser = true;
        const txt = String(step.content || step.text || '');
        if (/^(?:\[delegate\]|只读调研|独立只读代码审查|【审查)/.test(txt.trim())) isSub = true;
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          const name = String(tc.name || tc.tool_name || '');
          const argStr = typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || tc.args || '');
          if (name.includes('codegraph_explore') || (name === 'call_mcp_tool' && argStr.includes('codegraph'))) {
            cgCalls += 1;
          } else if (name.includes('fast_batch_search')) {
            batchCalls += 1;
          } else if (name === 'read_file' || name === 'edit_file' || name === 'write_file' || name.includes('fast_apply_edits')) {
            readOrEdit += 1;
          }
          if (
            name === 'read_file' ||
            name === 'view_file' ||
            name === 'read_files' ||
            name === 'read_multiple_files' ||
            name.includes('fast_read_slices') ||
            name.includes('fast_read_files')
          ) {
            const argNorm = argStr.replace(/\\+/g, '/').toLowerCase();
            if (argNorm.includes(sharedMapAbsLow) || argNorm.includes(privateMapSuffixLow)) {
              mapReadCalls += 1;
            } else if (relMapRe.test(argNorm)) {
              let parsedArgs = null;
              if (tc.arguments && typeof tc.arguments === 'object') {
                parsedArgs = tc.arguments;
              } else if (tc.args && typeof tc.args === 'object') {
                parsedArgs = tc.args;
              } else if (typeof tc.arguments === 'string') {
                try { parsedArgs = JSON.parse(tc.arguments); } catch { /* ignore */ }
              }
              const rawCwd = typeof parsedArgs?.cwd === 'string'
                ? parsedArgs.cwd.replace(/^"+|"+$/g, '').trim()
                : '';
              const normToolCwd = rawCwd ? rawCwd.replace(/\\+/g, '/').replace(/\/+$/, '').toLowerCase() : '';
              const cwdMatchesWs = !normToolCwd || normToolCwd === wsNormLow || normToolCwd.startsWith(`${wsNormLow}/`);
              if (cwdMatchesWs) mapReadCalls += 1;
            }
          }
        }
      }
    }

    if ((cgCalls + batchCalls + readOrEdit) < 2) continue;
    const bucket = isSub ? base.subagent : base.main;
    bucket.total += 1;
    if (hasInject) bucket.injected += 1;
    if (cgCalls > 0) bucket.usedCg += 1;
    bucket.cgCalls += cgCalls;
    bucket.batchSearchCalls += batchCalls;

    const pmBucket = isSub ? base.projectMap.subagent : base.projectMap.main;
    pmBucket.total += 1;
    if (hasMapInject) pmBucket.injected += 1;
    if (mapReadCalls > 0) pmBucket.readMap += 1;
    if (hasMapInject && mapReadCalls > 0) pmBucket.readAfterInject += 1;
    pmBucket.readCalls += mapReadCalls;
  }

  for (const b of [base.main, base.subagent]) {
    const denom = b.injected > 0 ? b.injected : b.total;
    b.triggerRate = denom > 0 ? Number(((b.usedCg / denom) * 100).toFixed(1)) : null;
    const searchTotal = b.cgCalls + b.batchSearchCalls;
    b.cgSearchShare = searchTotal > 0 ? Number(((b.cgCalls / searchTotal) * 100).toFixed(1)) : null;
  }

  for (const pm of [base.projectMap.main, base.projectMap.subagent]) {
    if (pm.injected > 0) {
      pm.readRate = Number(((pm.readAfterInject / pm.injected) * 100).toFixed(1));
    } else if (pm.total > 0 && pm.readMap > 0) {
      pm.readRate = Number(((pm.readMap / pm.total) * 100).toFixed(1));
    } else {
      pm.readRate = null;
    }
  }

  return base;
}

const GENERIC_PREFIX_TOKENS = new Set([
  'project', 'feedback', 'reference', 'memory', 'lesson', 'user', 'global', 'local',
  'the', 'for', 'and', 'with', 'from', 'that', 'this', 'fix', 'use', 'add', 'new', 'old',
  'dev', 'doc', 'docs', 'test', 'tests', 'src', 'app', 'web', 'api', 'run', 'set', 'get', 'all'
]);
const GENERIC_ZH_PREFIXES = new Set(['天工', '项目', '仓库', '本地', '本机', '当前', '关于', '使用', '测试']);

function extractClusterCandidates(title) {
  const raw = String(title || '').trim();
  if (!raw) return { two: '', one: '' };
  const low = raw.toLowerCase();
  const latinMatch = low.match(/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+/);
  if (latinMatch) {
    const parts = latinMatch[0].split(/[-_]+/).filter(Boolean);
    const trimmed = [];
    for (const p of parts) {
      if (trimmed.length === 0 && GENERIC_PREFIX_TOKENS.has(p)) continue;
      trimmed.push(p);
    }
    const two = trimmed.length >= 2 && trimmed[0].length >= 2 && trimmed[1].length >= 2
      ? `${trimmed[0]}-${trimmed[1]}`
      : '';
    const one = trimmed.length >= 1 && trimmed[0].length >= 3 && !GENERIC_PREFIX_TOKENS.has(trimmed[0])
      ? trimmed[0]
      : '';
    return { two, one };
  }
  const zhMatch = raw.match(/^[\u4e00-\u9fff]{3,}/);
  if (zhMatch) {
    const head2 = zhMatch[0].slice(0, 2);
    if (!GENERIC_ZH_PREFIXES.has(head2)) {
      return { two: zhMatch[0].slice(0, 4), one: zhMatch[0].slice(0, 3) };
    }
  }
  return { two: '', one: '' };
}

function extractWikiLinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(WIKI_LINK_RE)) {
    const raw = String(m[1] || '').split('|')[0].trim();
    const key = raw.toLowerCase();
    if (!raw || seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
  }
  return out;
}

function hasTriggerOverlap(list) {
  const seen = new Map();
  for (const it of list) {
    const tokens = new Set([
      ...(it.keywordTriggers || []).map((k) => `k:${k.toLowerCase()}`),
      ...(it.pathTriggers || []).map((p) => `p:${p.toLowerCase()}`)
    ]);
    for (const tk of tokens) {
      if (seen.has(tk)) return true;
      seen.set(tk, it.id);
    }
  }
  return false;
}

function isValidAuditTriggerPath(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  if (!s) return false;
  if (/^(?:~\/|\.\.\.\/|-)/.test(s)) return false;
  return isRelativeTriggerPath(s);
}

function collectMemoryHygieneHints(activeItems, wsRootByHash) {
  const titlesByWs = new Map();
  for (const it of activeItems) {
    const wsKey = it.workspaceHash || '(global)';
    if (!titlesByWs.has(wsKey)) titlesByWs.set(wsKey, new Set());
    const set = titlesByWs.get(wsKey);
    if (it.title) set.add(it.title.trim().toLowerCase());
    if (it.externalSlug) set.add(it.externalSlug.toLowerCase());
  }

  const hints = [];
  for (const it of activeItems) {
    const wsKey = it.workspaceHash || '(global)';
    const wsTitles = titlesByWs.get(wsKey) || new Set();
    const globalTitles = titlesByWs.get('(global)') || new Set();
    const issues = [];

    if (SLUG_TITLE_RE.test(it.title)) {
      issues.push({ kind: 'slug_title', detail: '标题为英文 slug，建议改为清晰的中文语义标题' });
    }
    if ((it.tier === 'T1' || it.tier === 'T2') && it.triggerCount === 0 && it.memoryType !== 'user') {
      issues.push({ kind: 'empty_triggers', detail: `${it.tier} 记忆无触发器，易长期零命中` });
    }
    const invalidPaths = (it.pathTriggers || []).filter((p) => !isValidAuditTriggerPath(p));
    if (invalidPaths.length > 0) {
      issues.push({ kind: 'invalid_path_trigger', detail: `含非法/非相对 path 触发器：${invalidPaths.slice(0, 3).join(', ')}` });
    }
    const broadKws = (it.keywordTriggers || []).filter((k) => BROAD_KEYWORD_TRIGGERS.has(k.trim().toLowerCase()));
    if (broadKws.length > 0) {
      issues.push({ kind: 'broad_keyword_trigger', detail: `含高噪音泛词触发器：${broadKws.slice(0, 4).join(', ')}` });
    }
    const deadLinks = (it.wikiLinks || []).filter((lk) => {
      const low = lk.toLowerCase();
      return !wsTitles.has(low) && !globalTitles.has(low);
    });
    if (deadLinks.length > 0) {
      issues.push({ kind: 'dead_wiki_link', detail: `含失效双链：${deadLinks.slice(0, 3).map((x) => `[[${x}]]`).join(', ')}` });
    }

    if (issues.length > 0) {
      hints.push({
        id: it.id,
        title: it.title,
        workspaceHash: it.workspaceHash,
        workspaceRoot: it.workspaceHash
          ? redactCredentialText(wsRootByHash.get(it.workspaceHash) || `project:${it.workspaceHash.slice(0, 8)}`)
          : '全局 (global)',
        sourceType: it.sourceType,
        tier: it.tier,
        issues
      });
    }
  }
  return hints;
}

function buildTopicClusters(activeItems, wsRootByHash) {
  const byWs = new Map();
  for (const item of activeItems) {
    const key = item.workspaceHash || '(global)';
    if (!byWs.has(key)) byWs.set(key, []);
    byWs.get(key).push(item);
  }
  const clusters = [];
  for (const [wsKey, items] of byWs.entries()) {
    if (items.length < 2) continue;
    const assigned = new Set();
    const label = wsKey === '(global)'
      ? '全局 (global)'
      : redactCredentialText(wsRootByHash.get(wsKey) || `project:${wsKey.slice(0, 8)}`);

    const pushPrefixCluster = (prefix, list) => {
      for (const it of list) assigned.add(it.id);
      const multiSubdomain = list.length >= 4 && !hasTriggerOverlap(list);
      clusters.push({
        clusterKey: prefix,
        clusterKind: 'prefix',
        cohesion: multiSubdomain ? 'prefix_only_multi_subdomain' : 'high',
        workspaceHash: wsKey === '(global)' ? '' : wsKey,
        workspaceRoot: label,
        count: list.length,
        memoryIds: list.map((x) => x.id),
        sampleTitles: list.slice(0, 6).map((x) => x.title),
        suggestedAction: multiSubdomain ? 'review_by_subdomain' : 'merge_or_distill_to_doc'
      });
    };

    // 1. 优先按 2 段语义前缀聚类（如 problem-export / agv-demo）
    if (items.length >= 3) {
      const twoGroups = new Map();
      for (const it of items) {
        const { two } = extractClusterCandidates(it.title);
        if (!two) continue;
        if (!twoGroups.has(two)) twoGroups.set(two, []);
        twoGroups.get(two).push(it);
      }
      for (const [prefix, list] of twoGroups.entries()) {
        if (list.length < 3) continue;
        pushPrefixCluster(prefix, list);
      }

      // 2. 剩余未入簇条目再按 1 段强业务前缀聚类（如 shuttle / miniload / ming）
      const oneGroups = new Map();
      for (const it of items) {
        if (assigned.has(it.id)) continue;
        const { one } = extractClusterCandidates(it.title);
        if (!one) continue;
        if (!oneGroups.has(one)) oneGroups.set(one, []);
        oneGroups.get(one).push(it);
      }
      for (const [prefix, list] of oneGroups.entries()) {
        if (list.length < 3) continue;
        pushPrefixCluster(prefix, list);
      }
    }

    // 3. 关联聚类：对未入前缀簇的条目，按 splitFrom 血缘、[[wiki-link]] 互引、或共享非泛化 pathGlobs 成簇（>=2 条）
    const remaining = items.filter((it) => !assigned.has(it.id));
    if (remaining.length >= 2) {
      const parent = new Map(remaining.map((it) => [it.id, it.id]));
      const edgeReason = new Map();
      const find = (x) => {
        let r = x;
        while (parent.get(r) !== r) r = parent.get(r);
        let cur = x;
        while (parent.get(cur) !== r) {
          const nxt = parent.get(cur);
          parent.set(cur, r);
          cur = nxt;
        }
        return r;
      };
      const union = (a, b, reasonTag) => {
        const ra = find(a);
        const rb = find(b);
        if (ra === rb) return;
        const root = Math.min(ra, rb);
        const child = Math.max(ra, rb);
        parent.set(child, root);
        if (!edgeReason.has(root)) edgeReason.set(root, reasonTag);
      };

      const idSet = new Set(remaining.map((it) => it.id));
      const titleToId = new Map();
      for (const it of remaining) {
        if (it.title) titleToId.set(it.title.trim().toLowerCase(), it.id);
        if (it.externalSlug) titleToId.set(it.externalSlug.toLowerCase(), it.id);
      }
      const pathOwner = new Map();
      for (const it of remaining) {
        if (it.splitFromId && idSet.has(it.splitFromId)) {
          union(it.id, it.splitFromId, `splitFrom:#${it.splitFromId}`);
        }
        for (const lk of it.wikiLinks || []) {
          const targetId = titleToId.get(lk.toLowerCase());
          if (targetId && targetId !== it.id) {
            union(it.id, targetId, `互引:${lk}`);
          }
        }
        for (const pt of it.pathTriggers || []) {
          const norm = normalizeSlashes(pt).toLowerCase();
          if (!norm.includes('/') || norm.includes('*') || norm.includes('?')) continue;
          if (pathOwner.has(norm)) union(it.id, pathOwner.get(norm), `共路径:${pt}`);
          else pathOwner.set(norm, it.id);
        }
      }

      const relGroups = new Map();
      for (const it of remaining) {
        const r = find(it.id);
        if (!relGroups.has(r)) relGroups.set(r, []);
        relGroups.get(r).push(it);
      }
      for (const [root, list] of relGroups.entries()) {
        if (list.length < 2) continue;
        clusters.push({
          clusterKey: edgeReason.get(root) || `关联簇#${root}`,
          clusterKind: 'relation',
          cohesion: 'high',
          workspaceHash: wsKey === '(global)' ? '' : wsKey,
          workspaceRoot: label,
          count: list.length,
          memoryIds: list.map((x) => x.id),
          sampleTitles: list.slice(0, 6).map((x) => x.title),
          suggestedAction: 'merge_or_dedup'
        });
      }
    }
  }
  clusters.sort((a, b) => b.count - a.count || a.clusterKey.localeCompare(b.clusterKey));
  return clusters.slice(0, 24);
}

/**
 * 记忆 6 桶确定性硬筛（原生 + 外部导入 + 仓库共享全纳入，附按项目聚合与碎片聚类）
 */
export function auditMemoriesSixBuckets({
  workspaceRoot = '',
  scope = 'all',
  dataDir,
  tiangongHome,
  homeDir,
  host,
  now = Date.now(),
  staleDays = 60,
  zombieDays = 30
} = {}) {
  const empty = {
    totalInspected: 0,
    counts: { A_anomaly: 0, B_brokenAnchor: 0, C_zombie: 0, D_duplicate: 0, E_staleReview: 0, F_healthy: 0 },
    externalSummary: { total: 0, active: 0, deleted: 0, dismissed: 0, pausedOrUnreachable: 0, neverDelivered: 0, highMisdelivery: 0 },
    byProject: [],
    topicClusters: [],
    hygieneHints: [],
    hygieneHintsTotal: 0,
    buckets: { A_anomaly: [], B_brokenAnchor: [], C_zombie: [], D_duplicate: [], E_staleReview: [], F_healthyCount: 0 }
  };

  const wsCtx = workspaceRoot ? resolveWorkspaceCtx(workspaceRoot) : null;
  const resolvedDataDir = resolvePluginDataDir({ dataDir });
  let db = null;
  try {
    db = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    if (!db) return empty;

    const clauses = ["status <> 'archived'"];
    const params = [];
    if (scope === 'global') {
      // 纯全局作用域仅检查全局/技术栈记忆（跨项目大扫除请使用 --scope all）
      clauses.push("scope IN ('global', 'stack')");
    } else if (scope === 'project') {
      if (!wsCtx) return empty;
      clauses.push("workspace_hash = ?");
      params.push(wsCtx.wsHash);
    }
    // scope === 'all' 时真正扫全库所有未归档记忆（含全部项目原生记忆 + 全部外部导入记忆 + 全局记忆），不再漏掉其他项目原生记忆

    const rows = db.prepare(`
      SELECT id, workspace_hash, scope, source_type, external_state, external_ref,
             memory_type, tier, status, health, title, guidance, description, why,
             how_to_apply, pinned, review_due_ms, created_ms, updated_ms, source_evidence_json
      FROM project_memories
      WHERE ${clauses.join(' AND ')}
      ORDER BY id ASC
    `).all(...params);

    if (rows.length === 0) return empty;

    // 聚合 memory_events 统计（单次扫描收敛提炼会话排除与 json_valid 保护，区分可归因送达/跨宿主渠道，并按核验/修订/降档水位校准）
    const ids = rows.map((r) => Number(r.id));
    const idsJson = JSON.stringify(ids);
    const isAttributableChannel = "channel IN ('session_start', 'dispatch_brief', 'context_reminder', 'guard', '')";
    const isConfirmedGet = "event_type = 'delivered' AND channel = 'memory_get' AND conversation_id <> '' AND detail_valid = 1 AND COALESCE(CASE WHEN detail_valid = 1 THEN json_extract(detail_json, '$.receiptConflict') END, 0) = 0";
    const afterReset = '(ts > last_reset_ms OR (ts = last_reset_ms AND id > last_reset_id))';
    const afterAdjust = '(ts > last_adjusted_ms OR (ts = last_adjusted_ms AND id > last_adjusted_id))';
    const eventStats = new Map();
    const statRows = db.prepare(`
      WITH scoped_events AS (
        SELECT id, memory_id, ts, event_type, conversation_id, channel, detail_json,
               CASE WHEN ${EVOLVE_MEMORY_EVENT_SQL} THEN 1 ELSE 0 END AS evolve_excluded,
               CASE WHEN json_valid(detail_json) THEN 1 ELSE 0 END AS detail_valid
        FROM memory_events
        WHERE memory_id IN (SELECT value FROM json_each(?))
      ),
      base AS (
        SELECT memory_id,
               MAX(CASE WHEN event_type = 'health_adjusted' THEN ts ELSE 0 END) AS last_adjusted_ms,
               MAX(CASE WHEN event_type = 'anchor_verified' THEN ts ELSE 0 END) AS last_verified_ms,
               MAX(CASE WHEN event_type = 'updated' THEN ts ELSE 0 END) AS last_updated_ms,
               MAX(CASE WHEN event_type IN ('anchor_verified', 'updated') THEN ts ELSE 0 END) AS last_reset_ms
        FROM scoped_events
        GROUP BY memory_id
      ),
      base_ids AS (
        SELECT b.memory_id,
               b.last_adjusted_ms,
               b.last_verified_ms,
               b.last_updated_ms,
               b.last_reset_ms,
               COALESCE(MAX(CASE WHEN se.event_type = 'health_adjusted' AND se.ts = b.last_adjusted_ms THEN se.id ELSE 0 END), 0) AS last_adjusted_id,
               COALESCE(MAX(CASE WHEN se.event_type IN ('anchor_verified', 'updated') AND se.ts = b.last_reset_ms THEN se.id ELSE 0 END), 0) AS last_reset_id
        FROM base b
        LEFT JOIN scoped_events se ON se.memory_id = b.memory_id AND se.event_type IN ('health_adjusted', 'anchor_verified', 'updated')
        GROUP BY b.memory_id
      ),
      enriched AS (
        SELECT se.*,
               COALESCE(bi.last_adjusted_ms, 0) AS last_adjusted_ms,
               COALESCE(bi.last_adjusted_id, 0) AS last_adjusted_id,
               COALESCE(bi.last_verified_ms, 0) AS last_verified_ms,
               COALESCE(bi.last_updated_ms, 0) AS last_updated_ms,
               COALESCE(bi.last_reset_ms, 0) AS last_reset_ms,
               COALESCE(bi.last_reset_id, 0) AS last_reset_id,
               COALESCE(
                 CASE WHEN se.event_type = 'misdelivered' AND se.detail_valid = 1
                      THEN NULLIF(CAST(json_extract(se.detail_json, '$.deliveredMs') AS INTEGER), 0) END,
                 CASE WHEN se.event_type = 'misdelivered' AND se.detail_valid = 1
                      THEN (SELECT d.ts FROM scoped_events d WHERE d.id = CAST(json_extract(se.detail_json, '$.deliveryId') AS INTEGER) LIMIT 1) END,
                 se.ts
               ) AS misdelivery_ref_ts
        FROM scoped_events se
        LEFT JOIN base_ids bi ON bi.memory_id = se.memory_id
      )
      SELECT memory_id,
             MAX(last_adjusted_ms) AS last_adjusted_ms,
             MAX(last_verified_ms) AS last_verified_ms,
             MAX(last_updated_ms) AS last_updated_ms,
             MAX(last_reset_ms) AS last_reset_ms,
             SUM(CASE WHEN event_type = 'delivered' AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS delivered,
             SUM(CASE WHEN event_type = 'delivered' AND ${isAttributableChannel} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS attributable_delivered,
             SUM(CASE WHEN event_type = 'delivered' AND ${isAttributableChannel} AND ${afterReset} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS attributable_delivered_since_reset,
             SUM(CASE WHEN event_type = 'delivered' AND channel NOT IN ('session_start', 'dispatch_brief', 'context_reminder', 'guard', 'memory_get', '') AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS unattributable_delivered,
             SUM(CASE WHEN event_type IN ('used', 'held') AND channel <> 'memory_get' AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS used_non_get,
             SUM(CASE WHEN event_type IN ('used', 'held') AND channel = 'memory_get' AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS used_get,
             SUM(CASE WHEN ${isConfirmedGet} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS confirmed_get_delivered,
             SUM(CASE WHEN event_type IN ('used', 'held') AND channel <> 'memory_get' AND ${afterReset} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS used_non_get_since_reset,
             SUM(CASE WHEN event_type IN ('used', 'held') AND channel = 'memory_get' AND ${afterReset} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS used_get_since_reset,
             SUM(CASE WHEN ${isConfirmedGet} AND ${afterReset} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS confirmed_get_delivered_since_reset,
             SUM(CASE WHEN event_type = 'misdelivered' AND ${isAttributableChannel} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS misdelivered,
             SUM(CASE WHEN event_type = 'misdelivered' AND ${isAttributableChannel} AND (misdelivery_ref_ts > last_adjusted_ms OR (misdelivery_ref_ts = last_adjusted_ms AND id > last_adjusted_id)) AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS misdelivered_since_adjust,
             SUM(CASE WHEN event_type = 'delivered' AND ${isAttributableChannel} AND ${afterAdjust} AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS attributable_delivered_since_adjust,
             SUM(CASE WHEN event_type = 'failed' AND evolve_excluded = 0 THEN 1 ELSE 0 END) AS failed,
             MAX(CASE WHEN event_type = 'delivered' AND evolve_excluded = 0 THEN ts ELSE 0 END) AS last_delivered_ms,
             MAX(CASE WHEN (event_type IN ('used', 'held') OR (${isConfirmedGet})) AND evolve_excluded = 0 THEN ts ELSE 0 END) AS last_used_ms
      FROM enriched
      GROUP BY memory_id
    `).all(idsJson);
    for (const s of statRows) {
      const used = Number(s.used_non_get || 0) + Math.max(Number(s.used_get || 0), Number(s.confirmed_get_delivered || 0));
      const usedSinceReset = Number(s.used_non_get_since_reset || 0) + Math.max(Number(s.used_get_since_reset || 0), Number(s.confirmed_get_delivered_since_reset || 0));
      eventStats.set(Number(s.memory_id), {
        delivered: Number(s.delivered || 0),
        attributableDelivered: Number(s.attributable_delivered || 0),
        attributableDeliveredSinceVerify: Number(s.attributable_delivered_since_reset || 0),
        unattributableDelivered: Number(s.unattributable_delivered || 0),
        used,
        usedSinceVerify: usedSinceReset,
        misdelivered: Number(s.misdelivered || 0),
        misdeliveredSinceAdjust: Number(s.misdelivered_since_adjust || 0),
        attributableDeliveredSinceAdjust: Number(s.attributable_delivered_since_adjust || 0),
        failed: Number(s.failed || 0),
        lastDeliveredMs: Number(s.last_delivered_ms || 0),
        lastUsedMs: Number(s.last_used_ms || 0),
        lastVerifiedMs: Number(s.last_verified_ms || 0),
        lastUpdatedEventMs: Number(s.last_updated_ms || 0),
        lastResetMs: Number(s.last_reset_ms || 0),
        lastAdjustedMs: Number(s.last_adjusted_ms || 0)
      });
    }

    // 单次加载全部可编辑触发器（用于 B 桶路径锚点核验、结构噪音检测与语义关联聚类）
    const triggersById = new Map();
    const trigRows = db.prepare(`
      SELECT memory_id, kind, value FROM memory_triggers
      WHERE kind IN ('path', 'keyword', 'command', 'error_category', 'behavior')
        AND memory_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(ids));
    for (const tr of trigRows) {
      const mid = Number(tr.memory_id);
      if (!triggersById.has(mid)) triggersById.set(mid, { paths: [], keywords: [], count: 0 });
      const bucket = triggersById.get(mid);
      const val = String(tr.value || '');
      bucket.count += 1;
      if (tr.kind === 'path') bucket.paths.push(val);
      else if (tr.kind === 'keyword') bucket.keywords.push(val);
    }

    // 收集跨层重复比对语料（个人文档节标题 + 项目规则标题）
    const crossLayerTitles = [];
    try {
      const pIdx = loadPersonalDocsIndex({ dataDir: resolvedDataDir, tiangongHome, homeDir, host, noWrite: true });
      for (const sec of pIdx.entries || []) {
        crossLayerTitles.push({ origin: 'personal_doc', label: sec.sectionPath || sec.title, grams: bigramSet(sec.title) });
      }
    } catch { /* ignore */ }
    if (wsCtx) {
      for (const rel of ['AGENTS.md', 'CLAUDE.md']) {
        const abs = join(wsCtx.normRoot, rel);
        if (!existsSync(abs)) continue;
        try {
          const text = readFileSync(abs, 'utf8');
          for (const m of text.matchAll(/^#{2,3}\s+(.+)$/gm)) {
            const heading = m[1].trim();
            if (heading.length >= 3) {
              crossLayerTitles.push({ origin: `project_rule:${rel}`, label: heading, grams: bigramSet(heading) });
            }
          }
        } catch { /* ignore */ }
      }
    }

    const wsRootByHash = buildWorkspaceRootMap(resolvedDataDir, wsCtx);

    const projectAgg = new Map();
    const ensureProj = (wsHash) => {
      const key = wsHash || '(global)';
      if (!projectAgg.has(key)) {
        projectAgg.set(key, {
          workspaceHash: wsHash || '',
          workspaceRoot: wsHash ? redactCredentialText(wsRootByHash.get(wsHash) || `project:${wsHash.slice(0, 8)}`) : '全局 (global)',
          isCurrentWorkspace: Boolean(wsCtx && wsHash === wsCtx.wsHash),
          nativeActive: 0,
          externalActive: 0,
          dismissed: 0,
          actionableCount: 0,
          activeIds: []
        });
      }
      return projectAgg.get(key);
    };

    const activeItems = [];
    const extSum = empty.externalSummary;

    for (const r of rows) {
      const isExt = r.source_type === 'external';
      const extState = String(r.external_state || '');
      const rowWsHash = String(r.workspace_hash || '');
      const proj = ensureProj(rowWsHash);
      const st = eventStats.get(Number(r.id)) || {
        delivered: 0, attributableDelivered: 0, attributableDeliveredSinceVerify: 0,
        unattributableDelivered: 0, used: 0, usedSinceVerify: 0,
        misdelivered: 0, misdeliveredSinceAdjust: 0, attributableDeliveredSinceAdjust: 0,
        failed: 0, lastDeliveredMs: 0, lastUsedMs: 0, lastVerifiedMs: 0, lastAdjustedMs: 0
      };
      const extMisCount = st.lastAdjustedMs > 0 ? st.misdeliveredSinceAdjust : st.misdelivered;
      const extMisDenom = st.lastAdjustedMs > 0 ? st.attributableDeliveredSinceAdjust : st.attributableDelivered;
      const extHighMis = extMisCount >= 3 && extMisDenom > 0 && (extMisCount / extMisDenom) >= 0.2;
      if (isExt) {
        extSum.total += 1;
        if (extState === 'active') extSum.active += 1;
        else if (extState === 'deleted') extSum.deleted += 1;
        else if (extState === 'dismissed') extSum.dismissed += 1;
        else extSum.pausedOrUnreachable += 1;
        if (extState === 'active' && st.delivered === 0) extSum.neverDelivered += 1;
        if (extState === 'active' && extHighMis) {
          extSum.highMisdelivery += 1;
        }
      }
      // 已主动退役静音（dismissed）的外部记忆不进入待审活跃池，但记入项目分布的 dismissed 计数
      if (isExt && extState === 'dismissed') {
        proj.dismissed += 1;
        continue;
      }
      if (isExt) proj.externalActive += 1;
      else proj.nativeActive += 1;
      proj.activeIds.push(Number(r.id));

      const title = redactCredentialText(String(r.title || ''));
      const fullText = `${r.title || ''}\n${r.description || ''}\n${r.guidance || ''}\n${r.why || ''}\n${r.how_to_apply || ''}`;
      let parsedEv = null;
      try { parsedEv = r.source_evidence_json ? JSON.parse(r.source_evidence_json) : null; } catch { parsedEv = null; }
      const trigInfo = triggersById.get(Number(r.id)) || { paths: [], keywords: [], count: 0 };
      const externalFileName = String(parsedEv?.fileName || '').replace(/\.md$/i, '').trim();
      activeItems.push({
        id: Number(r.id),
        title,
        scope: String(r.scope || ''),
        workspaceHash: String(r.workspace_hash || ''),
        sourceType: String(r.source_type || 'native'),
        externalState: extState,
        externalSlug: externalFileName,
        splitFromId: Math.trunc(Number(parsedEv?.splitFrom || 0)) || 0,
        memoryType: String(r.memory_type || ''),
        tier: String(r.tier || 'T1'),
        health: String(r.health || 'observing'),
        pinned: Boolean(r.pinned),
        reviewDueMs: Number(r.review_due_ms || 0),
        createdMs: Number(r.created_ms || 0),
        updatedMs: Number(r.updated_ms || 0),
        stats: st,
        fullText,
        wikiLinks: extractWikiLinks(fullText),
        titleGrams: bigramSet(title),
        pathTriggers: trigInfo.paths,
        keywordTriggers: trigInfo.keywords,
        triggerCount: trigInfo.count
      });
    }

    // 预计算记忆间重复对（D 桶）
    const dupMatches = new Map();
    const recordDup = (id, ref) => {
      if (!dupMatches.has(id)) dupMatches.set(id, []);
      dupMatches.get(id).push(ref);
    };
    for (let i = 0; i < activeItems.length; i += 1) {
      const a = activeItems[i];
      for (let j = i + 1; j < activeItems.length; j += 1) {
        const b = activeItems[j];
        if (a.workspaceHash && b.workspaceHash && a.workspaceHash !== b.workspaceHash) continue;
        const sim = jaccard(a.titleGrams, b.titleGrams);
        if (sim >= 0.62) {
          recordDup(a.id, `记忆 #${b.id}「${b.title}」（相似度 ${(sim * 100).toFixed(0)}%）`);
          recordDup(b.id, `记忆 #${a.id}「${a.title}」（相似度 ${(sim * 100).toFixed(0)}%）`);
        }
      }
      if (a.titleGrams.size >= 3) {
        for (const cl of crossLayerTitles) {
          if (cl.grams.size < 3) continue;
          const sim = jaccard(a.titleGrams, cl.grams);
          if (sim >= 0.68) {
            recordDup(a.id, `${cl.origin}「${cl.label}」`);
            break;
          }
        }
      }
    }

    const nowMs = Number(now || Date.now());
    const staleCutoffMs = nowMs - staleDays * DAY_MS;
    const zombieCutoffMs = nowMs - zombieDays * DAY_MS;
    empty.totalInspected = activeItems.length;

    // 跨项目 B 桶根目录与 deadLinkIgnore 缓存：--scope all 下按每条记忆所属真实项目目录核验路径锚点，避免漏检与重复读盘
    const resolvedWsByHash = new Map();
    const deadLinkIgnoreByRoot = new Map();
    if (wsCtx) resolvedWsByHash.set(wsCtx.wsHash, wsCtx.normRoot);
    const resolveTargetRootForItem = (wsHash) => {
      if (!wsHash) return wsCtx ? wsCtx.normRoot : '';
      if (resolvedWsByHash.has(wsHash)) return resolvedWsByHash.get(wsHash);
      const rawRoot = wsRootByHash.get(wsHash);
      const targetCtx = rawRoot ? resolveWorkspaceCtx(rawRoot) : null;
      const norm = targetCtx ? targetCtx.normRoot : '';
      resolvedWsByHash.set(wsHash, norm);
      return norm;
    };

    for (const item of activeItems) {
      const reasons = [];
      let bucket = 'F_healthy';
      let suggestedAction = 'keep';

      const isExt = item.sourceType === 'external';
      const isHardTier = item.tier === 'T3' || item.tier === 'T4';
      const misCount = item.stats.lastAdjustedMs > 0 ? item.stats.misdeliveredSinceAdjust : item.stats.misdelivered;
      const misDenom = item.stats.lastAdjustedMs > 0 ? item.stats.attributableDeliveredSinceAdjust : item.stats.attributableDelivered;
      const misRate = misDenom > 0 ? misCount / misDenom : 0;

      // A 桶：硬异常（外部源已删 / 健康异常 / 活跃外部高误送，降档后仅统计降档之后送达的新增误送）
      if (isExt && item.externalState === 'deleted') {
        bucket = 'A_anomaly';
        reasons.push('外部源文件已删除但记录仍处于 active');
        suggestedAction = 'dismiss';
      } else if (['conflicted', 'not_holding', 'over_delivered', 'outdated'].includes(item.health)) {
        bucket = 'A_anomaly';
        reasons.push(`健康状态异常：${item.health}`);
        if (isHardTier) {
          reasons.push(`硬档 ${item.tier} 绑定守卫/常驻规则，不可直接修订正文，需先在面板降级或撤销硬约束`);
          suggestedAction = 'review_hard_tier';
        } else {
          suggestedAction = item.health === 'over_delivered' ? 'downgrade' : 'review';
        }
      } else if (isExt && item.externalState === 'active' && misCount >= 3 && misRate >= 0.2) {
        bucket = 'A_anomaly';
        reasons.push(`外部记忆高频误送（可归因送达 ${misDenom} 次、误送 ${misCount} 次，误送率 ${(misRate * 100).toFixed(0)}%）`);
        suggestedAction = item.tier === 'T2' ? 'downgrade' : 'dismiss';
      }

      // B 桶：路径锚点失效（跨项目按各自所属真实根目录核验，全局记忆按当前工作区核验，越界 path 触发器安全跳过）
      const targetRoot = resolveTargetRootForItem(item.workspaceHash);
      if (bucket === 'F_healthy' && targetRoot) {
        if (!deadLinkIgnoreByRoot.has(targetRoot)) {
          deadLinkIgnoreByRoot.set(targetRoot, readPolicyDeadLinkIgnore(targetRoot));
        }
        const broken = findBrokenRepoPaths(targetRoot, item.fullText, {
          ignorePatterns: deadLinkIgnoreByRoot.get(targetRoot)
        });
        for (const pt of item.pathTriggers) {
          if (!pt.includes('*') && !pt.includes('?') && pt.includes('/') && isValidAuditTriggerPath(pt)) {
            const abs = resolve(targetRoot, pt);
            if (isInsideRoot(targetRoot, abs) && !existsSync(abs) && !broken.includes(pt)) broken.push(pt);
          }
        }
        if (broken.length > 0) {
          bucket = 'B_brokenAnchor';
          reasons.push(`引用路径已不存在：${broken.slice(0, 4).join(', ')}`);
          suggestedAction = isExt ? 'dismiss_or_convert' : 'rewrite_or_archive';
        }
      }

      // C 桶：长期僵尸（超期零送达，或可归因被动送达高频零使用；排除跨宿主不可归因渠道，并尊重人工核验与最近修订后的新观测窗）
      if (bucket === 'F_healthy' && !item.pinned) {
        const resetMs = Number(item.stats.lastResetMs || item.stats.lastVerifiedMs || 0);
        const verifiedValid = item.reviewDueMs > nowMs || resetMs > zombieCutoffMs;
        const zombieDelivered = resetMs > 0
          ? item.stats.attributableDeliveredSinceVerify
          : item.stats.attributableDelivered;
        const zombieUsed = resetMs > 0
          ? item.stats.usedSinceVerify
          : item.stats.used;
        if (!verifiedValid && item.createdMs > 0 && item.createdMs <= zombieCutoffMs && item.stats.delivered === 0) {
          bucket = 'C_zombie';
          reasons.push(`创建超过 ${zombieDays} 天且从未被送达`);
          suggestedAction = isExt ? 'dismiss' : 'archive_or_forget';
        } else if (zombieDelivered >= 10 && zombieUsed === 0) {
          bucket = 'C_zombie';
          reasons.push(`可归因送达 ${zombieDelivered} 次但 0 次被采纳使用`);
          suggestedAction = isExt ? 'dismiss_or_downgrade' : 'downgrade_or_forget';
        }
      }

      // D 桶：跨层重复/疑似冲突
      const dups = dupMatches.get(item.id) || [];
      if (bucket === 'F_healthy' && dups.length > 0) {
        bucket = 'D_duplicate';
        reasons.push(`疑似与现有条目重复：${dups.slice(0, 2).join('；')}`);
        suggestedAction = isExt ? 'dismiss_or_merge' : 'merge_or_archive';
      }

      // E 桶：超复核期或高龄待核验（project / reference 或全部未核验外部记忆）
      if (bucket === 'F_healthy') {
        const lastCheckMs = Math.max(item.updatedMs, item.stats.lastVerifiedMs);
        if (item.reviewDueMs > 0 && item.reviewDueMs <= nowMs) {
          bucket = 'E_staleReview';
          reasons.push('已超过预设复核到期时间');
          suggestedAction = 'verify_or_update';
        } else if (['project', 'reference'].includes(item.memoryType) && lastCheckMs > 0 && lastCheckMs <= staleCutoffMs) {
          bucket = 'E_staleReview';
          reasons.push(`${item.memoryType} 类记忆超过 ${staleDays} 天未核验`);
          suggestedAction = 'verify_or_archive';
        } else if (isExt && item.stats.lastVerifiedMs === 0 && item.stats.used === 0) {
          bucket = 'E_staleReview';
          reasons.push('外部导入只读记忆从未核验且尚无有效使用记录');
          suggestedAction = 'verify_or_dismiss';
        }
      }

      empty.counts[bucket] += 1;
      if (bucket === 'F_healthy') {
        empty.buckets.F_healthyCount += 1;
      } else {
        const proj = ensureProj(item.workspaceHash);
        proj.actionableCount += 1;
        empty.buckets[bucket].push({
          id: item.id,
          title: item.title,
          scope: item.scope,
          workspaceHash: item.workspaceHash,
          workspaceRoot: proj.workspaceRoot,
          sourceType: item.sourceType,
          externalState: item.externalState,
          memoryType: item.memoryType,
          tier: item.tier,
          isHardTier,
          health: item.health,
          reasons,
          suggestedAction,
          stats: {
            delivered: item.stats.delivered,
            attributableDelivered: item.stats.attributableDelivered,
            unattributableDelivered: item.stats.unattributableDelivered,
            used: item.stats.used,
            misdelivered: item.stats.misdelivered
          }
        });
      }
    }

    empty.byProject = Array.from(projectAgg.values())
      .map((p) => ({ ...p, activeTotal: p.nativeActive + p.externalActive }))
      .sort((a, b) => b.activeTotal - a.activeTotal || b.dismissed - a.dismissed || a.workspaceRoot.localeCompare(b.workspaceRoot));
    empty.topicClusters = buildTopicClusters(activeItems, wsRootByHash);
    const allHints = collectMemoryHygieneHints(activeItems, wsRootByHash);
    empty.hygieneHintsTotal = allHints.length;
    empty.hygieneHints = allHints.slice(0, 30);

    return empty;
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function collectMarkdownUnderDir(dirPath, rootDir, out, depth = 0) {
  if (depth > 5 || out.length >= MAX_DOCS_AUDIT_FILES) return;
  let ents;
  try { ents = readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
  ents.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of ents) {
    if (out.length >= MAX_DOCS_AUDIT_FILES) break;
    if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
    const abs = join(dirPath, ent.name);
    if (ent.isDirectory()) {
      collectMarkdownUnderDir(abs, rootDir, out, depth + 1);
    } else if (ent.isFile() && extname(ent.name).toLowerCase() === '.md') {
      if (TEMPLATE_DOC_BASENAMES.has(ent.name.toLowerCase())) continue;
      const st = statSync(abs);
      if (st.size <= 0 || st.size > 512 * 1024) continue;
      out.push({ abs, rel: normalizeSlashes(relative(rootDir, abs)), size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    }
  }
}

/**
 * 盘点当前项目的规则文件、.tiangong 契约、docs/ 死链与未索引大文档
 */
export function auditProjectDocsAndRules(workspaceRoot, opts = {}) {
  const ctx = resolveWorkspaceCtx(workspaceRoot);
  if (!ctx) return { ok: false, code: 'INVALID_WORKSPACE' };
  const nowMs = Number(opts.now || Date.now());
  const oldCutoffMs = nowMs - OLD_DOC_DAYS * DAY_MS;

  const structure = inspectProjectStructure(ctx.normRoot, opts);
  const watermark = readProjectSyncWatermark(ctx.normRoot, opts);
  const syncPreview = runProjectSync(ctx.normRoot, { ...opts, refreshAuto: false, advanceWatermark: false });

  // 1. 项目规则体检
  const ruleCandidates = ['AGENTS.md', 'CLAUDE.md', '.agents/AGENTS.md'];
  const agentsRulesDir = join(ctx.normRoot, '.agents', 'rules');
  if (existsSync(agentsRulesDir)) {
    try {
      for (const ent of readdirSync(agentsRulesDir, { withFileTypes: true })) {
        if (ent.isFile() && extname(ent.name).toLowerCase() === '.md') {
          ruleCandidates.push(`.agents/rules/${ent.name}`);
        }
      }
    } catch { /* ignore */ }
  }
  const deadLinkIgnore = readPolicyDeadLinkIgnore(ctx.normRoot);
  const projectRules = [];
  for (const rel of ruleCandidates) {
    const abs = join(ctx.normRoot, rel);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;
    const text = readFileSync(abs, 'utf8');
    const lines = text.split(/\r?\n/).length;
    const brokenPaths = findBrokenRepoPaths(ctx.normRoot, text, { ignorePatterns: deadLinkIgnore });
    const status = st.size >= PROJECT_RULE_CRITICAL_BYTES ? 'critical' : (st.size >= PROJECT_RULE_WARN_BYTES ? 'warn' : 'healthy');
    projectRules.push({ rel, bytes: st.size, lines, status, brokenPaths });
  }

  // 2. docs/ 文档盘点
  const l2 = discoverProjectDocFiles(ctx.normRoot, opts);
  const indexedSet = new Set(l2.files.map((f) => f.relPath.toLowerCase()));
  const allDocs = [];
  for (const dirName of ['docs', 'doc']) {
    const abs = join(ctx.normRoot, dirName);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      collectMarkdownUnderDir(abs, ctx.normRoot, allDocs, 0);
    }
  }

  const brokenDocs = [];
  const brokenArchiveDocs = [];
  const unindexedLargeDocs = [];
  const agedDocs = [];
  for (const doc of allDocs) {
    let text = '';
    try { text = readFileSync(doc.abs, 'utf8'); } catch { continue; }
    const lineCount = text.split(/\r?\n/).length;
    const brokenPaths = findBrokenRepoPaths(ctx.normRoot, text, { ignorePatterns: deadLinkIgnore });
    const indexed = indexedSet.has(doc.rel.toLowerCase());
    const isArchiveDoc = ARCHIVE_DOC_PATH_RE.test(doc.rel);
    if (brokenPaths.length > 0) {
      if (isArchiveDoc && !indexed) brokenArchiveDocs.push({ rel: doc.rel, indexed, brokenPaths });
      else brokenDocs.push({ rel: doc.rel, indexed, brokenPaths });
    }
    if (!indexed && !isArchiveDoc && (lineCount >= LARGE_PROJECT_DOC_LINES || doc.size >= LARGE_PROJECT_DOC_BYTES)) {
      unindexedLargeDocs.push({ rel: doc.rel, lines: lineCount, bytes: doc.size });
    }
    if (doc.mtimeMs <= oldCutoffMs) {
      agedDocs.push({ rel: doc.rel, ageDays: Math.floor((nowMs - doc.mtimeMs) / DAY_MS), indexed });
    }
  }

  return {
    ok: true,
    workspaceRoot: ctx.normRoot,
    projectKind: structure.ok ? structure.projectKind : 'existing',
    mapInitialized: Boolean(structure.ok && (structure.mapFiles.sharedExists || structure.mapFiles.privateExists)),
    watermarkExists: Boolean(watermark),
    commitsSinceSync: syncPreview.ok ? syncPreview.commitsSinceSync : 0,
    needsSemanticSync: syncPreview.ok ? syncPreview.drift.needsSemanticUpdate : false,
    projectRules,
    docsSummary: {
      totalDocsScanned: allDocs.length,
      l2IndexedFiles: l2.files.length,
      brokenDocsCount: brokenDocs.length,
      brokenArchiveDocsCount: brokenArchiveDocs.length,
      unindexedLargeDocsCount: unindexedLargeDocs.length,
      agedDocsCount: agedDocs.length
    },
    brokenDocs: brokenDocs.slice(0, 30),
    brokenArchiveDocs: brokenArchiveDocs.slice(0, 20),
    unindexedLargeDocs: unindexedLargeDocs.slice(0, 20),
    agedDocs: agedDocs.slice(0, 20)
  };
}

/**
 * 统一资产体检总入口（支持 scope = 'all' | 'global' | 'project'）
 */
export function runUnifiedAssetAudit(opts = {}) {
  const scope = ['all', 'global', 'project'].includes(String(opts.scope || 'all').toLowerCase())
    ? String(opts.scope || 'all').toLowerCase()
    : 'all';
  const nowMs = Number(opts.now || Date.now());
  const includeGlobal = scope === 'all' || scope === 'global';
  const hasWorkspaceArg = Boolean(String(opts.workspaceRoot || '').trim());
  const includeProject = hasWorkspaceArg && (scope === 'all' || scope === 'project');

  if (scope === 'project' && !hasWorkspaceArg) {
    return {
      ok: false,
      code: 'INVALID_WORKSPACE',
      message: 'scope=project 须提供有效工作区路径 --workspace',
      scope,
      auditedAtMs: nowMs,
      actionableCount: 0,
      status: 'error'
    };
  }
  if (includeProject && !resolveWorkspaceCtx(opts.workspaceRoot)) {
    return {
      ok: false,
      code: 'INVALID_WORKSPACE',
      message: '目标工作区目录不存在或无法访问',
      scope,
      auditedAtMs: nowMs,
      actionableCount: 0,
      status: 'error'
    };
  }

  const memories = auditMemoriesSixBuckets({
    workspaceRoot: includeProject ? opts.workspaceRoot : '',
    scope,
    dataDir: opts.dataDir,
    tiangongHome: opts.tiangongHome || opts.home,
    homeDir: opts.homeDir,
    host: opts.host,
    now: nowMs,
    staleDays: opts.staleDays || 60,
    zombieDays: opts.zombieDays || 30
  });

  const inbox = auditEvolutionInbox({
    workspaceRoot: includeProject ? opts.workspaceRoot : '',
    scope,
    dataDir: opts.dataDir,
    pluginRoot: opts.pluginRoot || '',
    currentPluginVersion: opts.currentPluginVersion || '',
    now: nowMs
  });

  let globalAssets = null;
  if (includeGlobal) {
    const personalRules = auditPersonalRules({
      host: opts.host || 'auto',
      dataDir: opts.dataDir,
      tiangongHome: opts.tiangongHome || opts.home,
      homeDir: opts.homeDir,
      agConfigRoot: opts.agConfigRoot,
      claudeConfigDir: opts.claudeConfigDir,
      codexConfigDir: opts.codexConfigDir
    });
    let skillsSummary = { scanned: 0, errors: 0, warnings: 0, high: 0, medium: 0, low: 0 };
    try {
      const skillDir = getSkillLibraryDir({
        dataDir: opts.dataDir,
        tiangongHome: opts.tiangongHome || opts.home,
        homeDir: opts.homeDir
      });
      if (skillDir && existsSync(skillDir)) {
        const skRes = auditSkillPaths([skillDir]);
        const scanned = Array.isArray(skRes?.scannedSkills) ? skRes.scannedSkills.length : 0;
        const high = Number(skRes?.summary?.high || 0);
        const medium = Number(skRes?.summary?.medium || 0);
        const low = Number(skRes?.summary?.low || 0);
        skillsSummary = {
          scanned,
          errors: high,
          warnings: medium + low,
          high,
          medium,
          low
        };
      }
    } catch { /* ignore */ }
    globalAssets = {
      personalRules: {
        status: personalRules.status,
        expandedBytes: personalRules.summary?.totalExpandedBytes || 0,
        crossHostIssues: personalRules.summary?.crossHostIssueCount || 0,
        unindexedLargeDocs: personalRules.summary?.unindexedLargeDocCount || 0,
        indexedSections: personalRules.personalDocs?.sectionCount || 0,
        suggestions: personalRules.suggestions || []
      },
      skillsSummary
    };
  }

  let projectAssets = null;
  let codegraphStats = null;
  if (includeProject) {
    projectAssets = auditProjectDocsAndRules(opts.workspaceRoot, { ...opts, now: nowMs });
    codegraphStats = collectCodegraphUsageStats(opts.workspaceRoot, { ...opts, now: nowMs });
  }

  const actionableCount = memories.counts.A_anomaly + memories.counts.B_brokenAnchor +
    memories.counts.C_zombie + memories.counts.D_duplicate + memories.counts.E_staleReview +
    inbox.inScopeCount +
    (projectAssets?.docsSummary?.brokenDocsCount || 0) +
    (globalAssets?.skillsSummary?.errors || 0) +
    (globalAssets?.personalRules?.status && globalAssets.personalRules.status !== 'healthy' ? 1 : 0);

  return redactCredentialsDeep({
    ok: true,
    scope,
    auditedAtMs: nowMs,
    actionableCount,
    status: (memories.counts.A_anomaly > 0 || inbox.inScopeCount > 0 || (projectAssets?.docsSummary?.brokenDocsCount || 0) > 0 || (globalAssets?.skillsSummary?.errors || 0) > 0 || globalAssets?.personalRules?.status === 'critical')
      ? 'needs_attention'
      : ((actionableCount > 0 || inbox.otherProjectsCount > 0) ? 'warn' : 'healthy'),
    memories,
    inbox,
    globalAssets,
    projectAssets,
    codegraphStats
  }).value;
}

/**
 * 渲染可读中文体检账单
 */
export function formatUnifiedAssetAuditText(report) {
  if (!report?.ok) return '资产体检执行失败';
  const m = report.memories;
  const extLine = m.externalSummary.active === 0 && m.externalSummary.deleted === 0 && m.externalSummary.pausedOrUnreachable === 0
    ? `- 外部导入概况：当前生效 0 条${m.externalSummary.dismissed > 0 ? `（防复活忽略墓碑 ${m.externalSummary.dismissed} 条，不进索引、零消耗）` : ''}`
    : `- 外部导入概况：当前生效 ${m.externalSummary.active} 条（源已删 ${m.externalSummary.deleted} / 零送达 ${m.externalSummary.neverDelivered} / 高误送 ${m.externalSummary.highMisdelivery}${m.externalSummary.dismissed > 0 ? `；另有防复活忽略墓碑 ${m.externalSummary.dismissed} 条，不进索引` : ''}）`;
  const lines = [
    `【天工统一资产体检账单】（范围：${report.scope}｜综合状态：${report.status}｜待处理项：${report.actionableCount}）`,
    '',
    `## 1. 记忆 6 桶硬筛（共检视 ${m.totalInspected} 条活跃记忆）`,
    `- A 桶硬异常（源已删/冲突/高误送）：${m.counts.A_anomaly} 条`,
    `- B 桶路径锚点失效：${m.counts.B_brokenAnchor} 条`,
    `- C 桶长期僵尸（零送达/高频零使用）：${m.counts.C_zombie} 条`,
    `- D 桶跨层重复聚类：${m.counts.D_duplicate} 条`,
    `- E 桶到期/高龄待核验：${m.counts.E_staleReview} 条`,
    `- F 桶健康活跃直通：${m.counts.F_healthy} 条`,
    extLine
  ];

  const appendBucket = (label, arr) => {
    if (!arr || arr.length === 0) return;
    lines.push(`  [${label}]`);
    for (const item of arr.slice(0, 12)) {
      lines.push(`  - #${item.id} (${item.sourceType}/${item.tier})「${item.title}」→ 建议：${item.suggestedAction}｜${item.reasons.join('；')}`);
    }
    if (arr.length > 12) lines.push(`  - ……其余 ${arr.length - 12} 条见 JSON 输出`);
  };
  appendBucket('A 桶硬异常', m.buckets.A_anomaly);
  appendBucket('B 桶路径失效', m.buckets.B_brokenAnchor);
  appendBucket('C 桶长期僵尸', m.buckets.C_zombie);
  appendBucket('D 桶疑似重复', m.buckets.D_duplicate);
  appendBucket('E 桶高龄待验', m.buckets.E_staleReview);

  if (Array.isArray(m.byProject) && m.byProject.length > 1) {
    const activeProjects = m.byProject.filter((p) => p.activeTotal > 0 || p.actionableCount > 0);
    const retiredProjects = m.byProject.filter((p) => p.activeTotal === 0 && p.actionableCount === 0);
    lines.push('', '### 按项目记忆分布（支持按已停更项目整批退役/归档）');
    for (const p of activeProjects.slice(0, 15)) {
      const curTag = p.isCurrentWorkspace ? ' [当前项目]' : '';
      const retiredNote = p.dismissed > 0 ? `｜静音墓碑 ${p.dismissed}` : '';
      lines.push(`- ${p.workspaceRoot}${curTag}：活跃 ${p.activeTotal}（原生 ${p.nativeActive} / 外部 ${p.externalActive}）${retiredNote}｜待处置 ${p.actionableCount}`);
    }
    if (activeProjects.length > 15) lines.push(`- ……其余 ${activeProjects.length - 15} 个活跃项目见 JSON 输出`);
    if (retiredProjects.length > 0) {
      const retiredTotal = retiredProjects.reduce((sum, p) => sum + Number(p.dismissed || 0), 0);
      lines.push(`- 另有 ${retiredProjects.length} 个历史项目已全部清零（共 ${retiredTotal} 条外部防复活墓碑，不占索引，明细见 JSON）`);
    }
  }

  if (Array.isArray(m.topicClusters) && m.topicClusters.length > 0) {
    lines.push('', '### 可合并/可沉淀回文档的碎片簇');
    for (const cl of m.topicClusters.slice(0, 12)) {
      const tag = cl.clusterKind === 'relation'
        ? `关联「${cl.clusterKey}」`
        : `前缀「${cl.clusterKey}」`;
      const cohesionNote = cl.cohesion === 'prefix_only_multi_subdomain'
        ? '｜多子域共用前缀，按子域拆核勿强揉'
        : '';
      lines.push(`- [${cl.workspaceRoot}] ${tag}共 ${cl.count} 条（#${cl.memoryIds.slice(0, 8).join(', #')}${cl.memoryIds.length > 8 ? '…' : ''}）${cohesionNote}：${cl.sampleTitles.slice(0, 3).join(' / ')}`);
    }
    if (m.topicClusters.length > 12) lines.push(`- ……其余 ${m.topicClusters.length - 12} 个碎片簇见 JSON 输出`);
  }

  if (Array.isArray(m.hygieneHints) && m.hygieneHints.length > 0) {
    lines.push('', `### 结构噪音提示（共 ${m.hygieneHintsTotal || m.hygieneHints.length} 条，不计入阻塞，可供深度瘦身参考）`);
    for (const h of m.hygieneHints.slice(0, 10)) {
      lines.push(`- #${h.id} (${h.workspaceRoot}/${h.tier})「${h.title}」：${h.issues.map((x) => x.detail).join('；')}`);
    }
    if ((m.hygieneHintsTotal || m.hygieneHints.length) > 10) {
      lines.push(`- ……其余 ${(m.hygieneHintsTotal || m.hygieneHints.length) - 10} 条见 JSON 输出`);
    }
  }

  if (report.inbox) {
    const ib = report.inbox;
    lines.push(
      '',
      `## 2. 演进收件箱待审提案（全库 pending ${ib.totalPending} 条｜当前范围 ${ib.inScopeCount} 条｜其他工作区 ${ib.otherProjectsCount} 条）`
    );
    const appendInboxList = (label, arr, limit) => {
      if (!arr || arr.length === 0) return;
      if (label) lines.push(`  [${label}]`);
      for (const item of arr.slice(0, limit)) {
        const flagNote = item.needsRewrite ? '｜含占位符需改写或驳回' : (item.panelApprovalRequired ? '｜硬档/规则补丁须面板确认或驳回' : '');
        lines.push(`  - 提案 #${item.id} [${item.source}/${item.targetKind}] (${item.workspaceRoot})「${item.title}」｜预检：${item.preflight.state}｜建议：${item.suggestedAction}${flagNote}${item.summary ? `｜摘要：${item.summary}` : ''}`);
      }
      if (arr.length > limit) lines.push(`  - ……其余 ${arr.length - limit} 条见 JSON 输出`);
    };
    appendInboxList('', ib.items, 15);
    appendInboxList('其他工作区待审提案（跨项目收件箱共见，批复后可一并处理）', ib.otherProjects, 10);
  }

  if (report.globalAssets) {
    const pr = report.globalAssets.personalRules;
    const sk = report.globalAssets.skillsSummary;
    lines.push(
      '',
      '## 3. 全局规则、个人文档与技能库',
      `- 宿主全局常驻规则：${pr.status}（展开 ${(pr.expandedBytes / 1024).toFixed(1)} KB｜跨宿主问题 ${pr.crossHostIssues}｜未索引大文档 ${pr.unindexedLargeDocs}｜已索引个人文档 ${pr.indexedSections} 节）`,
      `- 天工技能库静态健康：已检 ${sk.scanned} 项（错误 ${sk.errors} / 警告 ${sk.warnings}）`
    );
  }

  if (report.projectAssets?.ok) {
    const p = report.projectAssets;
    lines.push(
      '',
      '## 4. 当前项目规则、文档与同步水位',
      `- 宏观地图：${p.mapInitialized ? '已建档' : '未建档（建议运行 /kb-init）'}｜距上次同步提交数：${p.commitsSinceSync}｜需语义同步：${p.needsSemanticSync ? '是' : '否'}`,
      `- 项目规则：${p.projectRules.map((r) => `${r.rel}(${(r.bytes / 1024).toFixed(1)}KB/${r.status}${r.brokenPaths.length ? `/死链${r.brokenPaths.length}` : ''})`).join(', ') || '无'}`,
      `- 项目文档：共扫 ${p.docsSummary.totalDocsScanned} 篇｜L2 已索引 ${p.docsSummary.l2IndexedFiles} 篇｜现行死链 ${p.docsSummary.brokenDocsCount} 篇｜历史计划/归档含旧路径 ${p.docsSummary.brokenArchiveDocsCount || 0} 篇｜未索引大文档 ${p.docsSummary.unindexedLargeDocsCount} 篇｜超 90 天未改 ${p.docsSummary.agedDocsCount} 篇`
    );
    for (const bd of p.brokenDocs.slice(0, 8)) {
      lines.push(`  - 现行死链 ${bd.rel}：${bd.brokenPaths.slice(0, 5).join(', ')}`);
    }
  }

  if (report.codegraphStats) {
    const cg = report.codegraphStats;
    lines.push(
      '',
      '## 5. CodeGraph（L3）真实触发实况',
      `- 索引状态：${cg.indexed ? `已索引（${(cg.dbSizeBytes / 1024).toFixed(0)} KB，距今 ${cg.dbAgeHours ?? '?'} 小时）` : '未建索引'}`
    );
    if (cg.sampled) {
      lines.push(
        `- 近 ${cg.sinceDays} 天主会话：触发率 ${cg.main.triggerRate !== null ? `${cg.main.triggerRate}%` : '无样本'}（${cg.main.usedCg}/${cg.main.injected || cg.main.total} 会话，调用 ${cg.main.cgCalls} 次，占搜索 ${cg.main.cgSearchShare !== null ? `${cg.main.cgSearchShare}%` : '-'}）`,
        `- 近 ${cg.sinceDays} 天子代理：触发率 ${cg.subagent.triggerRate !== null ? `${cg.subagent.triggerRate}%` : '无样本'}（${cg.subagent.usedCg}/${cg.subagent.injected || cg.subagent.total} 会话，调用 ${cg.subagent.cgCalls} 次，占搜索 ${cg.subagent.cgSearchShare !== null ? `${cg.subagent.cgSearchShare}%` : '-'}）`
      );
      const pm = cg.projectMap?.main;
      if (pm) {
        if (pm.injected > 0) {
          lines.push(`- 近 ${cg.sinceDays} 天项目地图（L1）主会话翻阅率：${pm.readRate}%（L1 注入 ${pm.injected} 会话中翻阅 ${pm.readAfterInject} 会话，累计翻阅 ${pm.readMap} 会话 / ${pm.readCalls} 次）`);
        } else if (pm.readMap > 0) {
          lines.push(`- 近 ${cg.sinceDays} 天项目地图（L1）主会话翻阅：${pm.readMap}/${pm.total} 会话（读取 ${pm.readCalls} 次，暂未检测到 L1 注入样本）`);
        } else {
          lines.push(`- 近 ${cg.sinceDays} 天项目地图（L1）主会话翻阅率：无样本（暂未检测到 L1 注入或翻阅记录）`);
        }
      }
    }
  }

  return lines.join('\n');
}

function inspectProjectDirQuick(dirPath) {
  if (!dirPath || dirPath.startsWith('全局')) return { exists: true, isGlobal: true };
  if (!existsSync(dirPath)) return { exists: false };
  let lastCommit = null;
  try {
    const out = execFileSync('git', ['-C', dirPath, 'log', '-1', '--format=%ci | %h | %s'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true
    }).trim();
    if (out) lastCommit = redactCredentialText(out);
  } catch { /* 非 git 仓或无提交 */ }
  return {
    exists: true,
    hasAgentsMd: existsSync(join(dirPath, 'AGENTS.md')),
    hasClaudeMd: existsSync(join(dirPath, 'CLAUDE.md')),
    hasDocsDir: existsSync(join(dirPath, 'docs')),
    hasSharedMemory: existsSync(join(dirPath, '.tiangong', 'memory.json')),
    lastCommit
  };
}

function safeProjectExportSlug(workspaceRoot, wsHash) {
  if (!wsHash) return 'global';
  const base = basename(String(workspaceRoot || '')).replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  return `${base.slice(0, 32)}-${String(wsHash).slice(0, 8)}`;
}

/**
 * 只读按项目脱敏导出活跃记忆分片，供 /kb-audit 深度跨项目大扫除直接派并行子代理核查
 */
export function exportActiveMemoriesByProject({
  outDir,
  auditReport,
  dataDir
} = {}) {
  const rawOutDir = typeof outDir === 'string' ? outDir.trim() : '';
  if (!rawOutDir) return { ok: false, code: 'INVALID_OUT_DIR', message: '缺少有效的导出目录 --export-active' };
  const targetDir = resolve(rawOutDir);
  const resolvedDataDir = resolvePluginDataDir({ dataDir });
  const byProject = Array.isArray(auditReport?.memories?.byProject) ? auditReport.memories.byProject : [];
  const activeProjects = byProject.filter((p) => Number(p.activeTotal || 0) > 0);
  const allIds = activeProjects.flatMap((p) => (Array.isArray(p.activeIds) ? p.activeIds.map(Number) : []));
  const rows = allIds.length > 0 ? listProjectMemories({ dataDir: resolvedDataDir, ids: allIds }) : [];
  const rowById = new Map(rows.map((r) => [Number(r.id), r]));

  try {
    const groupsDir = join(targetDir, 'groups');
    mkdirSync(groupsDir, { recursive: true });
    const files = [];
    for (const proj of activeProjects) {
      const slug = safeProjectExportSlug(proj.workspaceRoot, proj.workspaceHash);
      const filePath = join(groupsDir, `${slug}.json`);
      const dirInfo = inspectProjectDirQuick(proj.workspaceRoot);
      const memories = (proj.activeIds || [])
        .map((id) => rowById.get(Number(id)))
        .filter(Boolean)
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map((m) => ({ workspaceRoot: proj.workspaceRoot, ...m }));
      const payload = redactCredentialsDeep({
        workspaceHash: proj.workspaceHash || '',
        workspaceRoot: proj.workspaceRoot,
        nativeActive: proj.nativeActive,
        externalActive: proj.externalActive,
        activeTotal: memories.length,
        dirInfo,
        memories
      }).value;
      writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
      files.push({
        slug,
        filePath: normalizeSlashes(filePath),
        workspaceRoot: proj.workspaceRoot,
        activeTotal: memories.length,
        nativeActive: proj.nativeActive,
        externalActive: proj.externalActive,
        lastCommit: dirInfo.lastCommit || null
      });
    }

    const indexPath = join(targetDir, 'index.json');
    const indexPayload = redactCredentialsDeep({
      scope: auditReport?.scope || 'all',
      totalActive: allIds.length,
      projectCount: files.length,
      topicClusters: auditReport?.memories?.topicClusters || [],
      hygieneHintsTotal: auditReport?.memories?.hygieneHintsTotal || 0,
      files
    }).value;
    writeFileSync(indexPath, JSON.stringify(indexPayload, null, 2), 'utf8');
    return {
      ok: true,
      outDir: normalizeSlashes(targetDir),
      indexPath: normalizeSlashes(indexPath),
      totalActive: allIds.length,
      projectCount: files.length,
      files
    };
  } catch (err) {
    return {
      ok: false,
      code: 'EXPORT_WRITE_FAILED',
      message: `写入活跃记忆导出目录失败：${err?.message || String(err)}`
    };
  }
}
