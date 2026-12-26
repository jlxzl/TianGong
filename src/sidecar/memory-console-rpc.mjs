/**
 * 天工（TianGong）面板「演进与记忆」新增 RPC（§9）：外部导入、项目 CLAUDE.md 接入提示、外部记忆转为天工记忆、
 * 技能库（生成、收归、宿主开关）与常驻规则接入
 * - 由 cdp-bridge 的 dispatchRpc 在未命中内置方法时转发；参数校验失败抛 INVALID_PARAMS，业务失败抛带 code 的错误
 * - 只做参数校验与编排，领域逻辑在 src/core 下的模块里
 * - 会改宿主目录的操作（立即生成技能、接入或撤销常驻规则、收归技能）要求 confirm: true，否则返回 requiresConfirmation
 */

import { readFileSync } from 'node:fs';
import { sharedEditVersion } from '../core/repo-memory-key.mjs';
import { decodeTextFile, describeEncoding } from '../core/text-file-encoding.mjs';
import { applyMemoryChangeDirect } from '../core/evolution-engine.mjs';
import {
  listMemoryEvents,
  listMemoryRevisions,
  listProjectMemories,
  listRecentMemoryRevisions
} from '../core/evolution-store.mjs';
import { readMemoryFile } from '../core/memory-files.mjs';
import { listMemoryFileIssues } from '../core/memory-file-guard.mjs';
import { validateMemoryPatch } from '../core/memory-routing.mjs';
import { acknowledgeRepoMigration, readMigrationStatus } from '../core/migration-status.mjs';
import { reconcileRepoMigrationRecords, resolveReviewChecklistPath } from '../core/repo-tiangong.mjs';
import { describeTiangongConfig, resolveTiangongHomeForData } from '../core/tiangong-home.mjs';
import {
  EXTERNAL_SOURCE_IDS,
  dismissExternalSourceHint,
  getExternalSourceStatus,
  linkExternalProject,
  listExternalSourceStatuses,
  setExternalSourceEnabled,
  syncExternalSource
} from '../core/external-sources.mjs';
import {
  applyMemoryPatch,
  convertExternalMemory,
  discardMemoryFileEdit,
  markMemoryDuplicate,
  reconcileMemoryFiles,
  rollbackMemoryRevision
} from '../core/memory-service.mjs';
import { addProjectClaudeMdReference, listProjectClaudeMdHints } from '../core/project-rule-hints.mjs';
import {
  cancelPendingResidentRuleChange,
  getResidentRuleStatus,
  requestResidentRuleChange
} from '../core/resident-rule-link.mjs';
import {
  SKILL_HOST_IDS,
  adoptHostSkill,
  getSkillLibraryStatus,
  previewSkillForHost,
  setSkillHostEnabled,
  syncSkillLibrary
} from '../core/skill-library.mjs';
import {
  addPersonalDocSource,
  getPersonalDocsConfig,
  removePersonalDocSource,
  setPersonalDocsEnabled
} from '../core/personal-docs.mjs';
import { auditPersonalRules } from '../core/personal-rules-audit.mjs';

/** 写入宿主技能列表或常驻规则后，运行中的会话下一轮会重建一次提示缓存 */
export const CACHE_REBUILD_NOTE = '运行中的会话下一轮会重建一次提示缓存；默认等到没有运行中的会话且缓存过期后再写入。';

export const MEMORY_CONSOLE_RPC_METHODS = Object.freeze([
  'external.getStatus',
  'external.setEnabled',
  'external.linkProject',
  'external.dismissHint',
  'external.syncNow',
  'external.listProjectRuleHints',
  'external.addProjectRuleReference',
  'personalDocs.getStatus',
  'personalDocs.setEnabled',
  'personalDocs.addSource',
  'personalDocs.removeSource',
  'evolution.convertExternalMemory',
  'evolution.markExternalDuplicate',
  'skills.getStatus',
  'skills.setHostEnabled',
  'skills.generateNow',
  'skills.adopt',
  'skills.preview',
  'rules.getStatus',
  'rules.connect',
  'rules.disconnect',
  'rules.cancelPending',
  'evolution.getConsoleState',
  'evolution.resyncMemoryFiles',
  'evolution.discardMemoryFileEdit',
  'evolution.getMemoryDetail',
  'evolution.editMemory',
  'evolution.deleteMemory',
  'evolution.setMemoryPinned',
  'evolution.setMemoryTier',
  'evolution.rollbackRevision',
  'migration.getStatus',
  'migration.acknowledgeRepo',
  'review.getChecklist'
]);

const DAY_MS = 24 * 3600 * 1000;
const RECENT_SAVED_DAYS = 14;
const RECENT_AUTO_DAYS = 30;
const SOFT_TIERS = new Set(['T0', 'T1', 'T2']);
const REVISION_TEXT_LIMIT = 2000;
const MAX_CHECKLIST_BYTES = 256 * 1024;
const CONTENT_KEYS = Object.freeze(['title', 'body', 'why', 'howToApply', 'description', 'memoryType']);

function trimSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return null;
  const cut = (v) => (typeof v === 'string' && v.length > REVISION_TEXT_LIMIT ? `${v.slice(0, REVISION_TEXT_LIMIT)}…` : v);
  return {
    title: snap.title,
    memoryType: snap.memoryType,
    scope: snap.scope,
    description: cut(snap.description),
    body: cut(snap.body),
    why: cut(snap.why),
    howToApply: cut(snap.howToApply),
    tier: snap.tier,
    pinned: snap.pinned,
    status: snap.status,
    hosts: snap.hosts,
    triggers: Array.isArray(snap.triggers) ? snap.triggers.slice(0, 40) : [],
    ...(snap.duplicateOf ? { duplicateOf: snap.duplicateOf } : {})
  };
}

/**
 * 审查清单解析：按「## 小节」分组列出「- 」条目
 */
export function parseChecklistText(text) {
  const sections = [];
  let cur = { heading: '', items: [] };
  for (const raw of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const h = /^#{2,3}\s+(.+)$/.exec(raw);
    if (h) {
      if (cur.heading || cur.items.length > 0) sections.push(cur);
      cur = { heading: h[1].trim(), items: [] };
      continue;
    }
    const li = /^\s*[-*]\s+(.+)$/.exec(raw);
    if (li) cur.items.push(li[1].trim());
  }
  if (cur.heading || cur.items.length > 0) sections.push(cur);
  return sections;
}

const METHOD_SET = new Set(MEMORY_CONSOLE_RPC_METHODS);

/**
 * 创建 RPC 处理器：ctx 由 cdp-bridge 注入
 * { dataDir, appDataDir, claudeConfigDir, getServiceWorkers, collectKnownWorkspaces, rebuildIndexesForScope,
 *   broadcastEvolutionUpdated, createInvalidParamsError, createCodedError }
 */
export function createMemoryConsoleRpc(ctx) {
  const {
    dataDir,
    appDataDir,
    claudeConfigDir,
    getServiceWorkers,
    getSettings,
    collectKnownWorkspaces,
    broadcastEvolutionUpdated,
    createInvalidParamsError,
    createCodedError
  } = ctx;
  const adapterOpts = claudeConfigDir ? { claudeConfigDir } : {};
  const hostOpts = () => ({
    dataDir,
    appDataDir,
    ...(claudeConfigDir ? { claudeConfigDir } : {}),
    settings: typeof getSettings === 'function' ? getSettings() : null
  });

  function requireHost(raw) {
    const host = typeof raw === 'string' ? raw.trim() : '';
    if (!SKILL_HOST_IDS.includes(host)) throw createInvalidParamsError(`未知的宿主：${host || '空'}`);
    return host;
  }

  function stringList(raw, label) {
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) throw createInvalidParamsError(`${label} 必须为字符串数组。`);
    return raw.map((x) => x.trim()).filter(Boolean);
  }

  function requireSourceId(params) {
    const id = typeof params?.sourceId === 'string' && params.sourceId.trim() ? params.sourceId.trim() : 'claude';
    if (!EXTERNAL_SOURCE_IDS.includes(id)) throw createInvalidParamsError(`未知的外部来源：${id}`);
    return id;
  }

  function knownRoots() {
    try {
      return (collectKnownWorkspaces() || []).map((w) => w.workspaceRoot).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function runSyncNow(sourceId) {
    const workers = getServiceWorkers() || {};
    if (typeof workers.evolutionMaintainer?.runExternalSyncNow === 'function') {
      return workers.evolutionMaintainer.runExternalSyncNow({ sourceId });
    }
    const res = syncExternalSource(sourceId, { dataDir, adapterOpts, workspaceRoots: knownRoots() });
    return { ok: res.ok !== false, sources: { [sourceId]: res } };
  }

  // 设置已提交，后续同步失败时仍通知面板刷新，避免把部分成功显示成全部成功或配置未保存。
  function checkImportSync(sync, sourceId, applied = '') {
    if (sync?.ok !== false) return;
    const result = sync.sources?.[sourceId];
    throw createCodedError(applied + (result?.message || '外部来源同步未完成，请稍后重试'), result?.code || 'IMPORT_SYNC_FAILED', 409);
  }

  function failIfNotOk(res) {
    if (res && res.ok === false) {
      throw createCodedError(res.message || '操作失败', res.code || 'RPC_ERROR', res.code === 'LOCKED' ? 409 : 400);
    }
    return res;
  }

  async function dispatch(method, params = {}) {
    switch (method) {
      case 'external.getStatus': {
        if (params?.sourceId) {
          return { ok: true, source: getExternalSourceStatus(requireSourceId(params), { dataDir, adapterOpts }) };
        }
        return { ok: true, sources: listExternalSourceStatuses({ dataDir, adapterOpts }) };
      }
      case 'external.setEnabled': {
        const sourceId = requireSourceId(params);
        if (typeof params?.enabled !== 'boolean') throw createInvalidParamsError('参数 enabled 必须为布尔值。');
        if (params.enabled) {
          const status = getExternalSourceStatus(sourceId, { dataDir, adapterOpts, detect: false });
          if (!status.available) {
            throw createCodedError(`未检测到 ${status.label}，不能开启导入。`, 'SOURCE_NOT_FOUND', 409);
          }
        }
        const res = failIfNotOk(setExternalSourceEnabled(sourceId, params.enabled, { dataDir, adapterOpts }));
        const sync = params.enabled ? await runSyncNow(sourceId) : null;
        broadcastEvolutionUpdated({ action: 'externalImport', sourceId, enabled: params.enabled });
        checkImportSync(sync, sourceId, '已开启导入。');
        return { ok: true, enabled: res.enabled, sync, source: getExternalSourceStatus(sourceId, { dataDir, adapterOpts }) };
      }
      case 'external.linkProject': {
        const sourceId = requireSourceId(params);
        const projectKey = typeof params?.projectKey === 'string' ? params.projectKey.trim() : '';
        if (!projectKey) throw createInvalidParamsError('缺少来源项目目录名 projectKey。');
        const workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        failIfNotOk(linkExternalProject(sourceId, projectKey, workspaceRoot, { dataDir }));
        const sync = await runSyncNow(sourceId);
        broadcastEvolutionUpdated({ action: 'externalImport', sourceId, projectKey });
        checkImportSync(sync, sourceId, workspaceRoot ? '已关联工作区。' : '已解除工作区关联。');
        return { ok: true, sync, source: getExternalSourceStatus(sourceId, { dataDir, adapterOpts }) };
      }
      case 'external.dismissHint': {
        const sourceId = requireSourceId(params);
        failIfNotOk(dismissExternalSourceHint(sourceId, { dataDir }));
        return { ok: true };
      }
      case 'external.syncNow': {
        const sourceId = requireSourceId(params);
        const sync = await runSyncNow(sourceId);
        broadcastEvolutionUpdated({ action: 'externalImport', sourceId });
        checkImportSync(sync, sourceId);
        return { ok: true, sync, source: getExternalSourceStatus(sourceId, { dataDir, adapterOpts }) };
      }
      case 'external.listProjectRuleHints': {
        return { ok: true, items: listProjectClaudeMdHints(knownRoots(), { appDataDir }) };
      }
      case 'external.addProjectRuleReference': {
        const workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        if (!workspaceRoot) throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        if (params?.confirm !== true) {
          return {
            ok: false,
            requiresConfirmation: true,
            targetPath: '.agents/AGENTS.md',
            line: '@[项目规则](../CLAUDE.md)'
          };
        }
        return failIfNotOk(addProjectClaudeMdReference(workspaceRoot, { appDataDir }));
      }
      case 'personalDocs.getStatus': {
        const cfg = getPersonalDocsConfig({ dataDir });
        const audit = auditPersonalRules({ dataDir, host: 'antigravity' });
        return {
          ok: true,
          configOk: cfg.ok,
          configError: cfg.ok ? null : { code: cfg.code, message: cfg.message },
          enabled: cfg.config.enabled,
          audit
        };
      }
      case 'personalDocs.setEnabled': {
        if (typeof params?.enabled !== 'boolean') throw createInvalidParamsError('参数 enabled 必须为布尔值。');
        failIfNotOk(setPersonalDocsEnabled(params.enabled, { dataDir }));
        if (typeof broadcastEvolutionUpdated === 'function') broadcastEvolutionUpdated({ action: 'personalDocs', enabled: params.enabled });
        return { ok: true, enabled: params.enabled, audit: auditPersonalRules({ dataDir, host: 'antigravity' }) };
      }
      case 'personalDocs.addSource': {
        const rawPath = typeof params?.path === 'string' ? params.path.trim() : '';
        if (!rawPath) throw createInvalidParamsError('缺少文档或目录路径 path。');
        const mode = typeof params?.mode === 'string' ? params.mode.trim().toLowerCase() : 'auto';
        const res = failIfNotOk(addPersonalDocSource({
          path: rawPath,
          mode,
          sensitive: params?.sensitive === true || mode === 'pointer',
          label: typeof params?.label === 'string' ? params.label.trim() : ''
        }, { dataDir }));
        if (typeof broadcastEvolutionUpdated === 'function') broadcastEvolutionUpdated({ action: 'personalDocs', added: rawPath });
        return { ok: true, replaced: Boolean(res.replaced), source: res.source, audit: auditPersonalRules({ dataDir, host: 'antigravity' }) };
      }
      case 'personalDocs.removeSource': {
        const rawPath = typeof params?.path === 'string' ? params.path.trim() : '';
        if (!rawPath) throw createInvalidParamsError('缺少要移除的路径 path。');
        const res = failIfNotOk(removePersonalDocSource(rawPath, { dataDir }));
        if (typeof broadcastEvolutionUpdated === 'function') broadcastEvolutionUpdated({ action: 'personalDocs', removed: rawPath });
        return { ok: true, removed: Boolean(res.removed), audit: auditPersonalRules({ dataDir, host: 'antigravity' }) };
      }
      case 'evolution.convertExternalMemory': {
        const id = Number(params?.id);
        if (!Number.isInteger(id) || id <= 0) throw createInvalidParamsError('记忆编号 id 必须为正整数。');
        const scope = params?.scope === 'global' ? 'global' : 'project';
        const res = failIfNotOk(convertExternalMemory({
          id,
          scope,
          workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : ''
        }, { dataDir, actor: 'panel' }));
        broadcastEvolutionUpdated({ action: 'convertExternalMemory', memoryId: id });
        return res;
      }
      case 'evolution.markExternalDuplicate': {
        const id = Number(params?.id);
        if (!Number.isInteger(id) || id <= 0) throw createInvalidParamsError('记忆编号 id 必须为正整数。');
        let target = null;
        if (params?.clear !== true) {
          const memoryId = Number(params?.memoryId);
          const filePath = typeof params?.filePath === 'string' ? params.filePath.trim() : '';
          if (!(Number.isInteger(memoryId) && memoryId > 0) && !filePath) {
            throw createInvalidParamsError('需要 memoryId（外部记忆编号）或 filePath（外部文件绝对路径，可带 section）；清除标注传 clear: true。');
          }
          target = {
            ...(Number.isInteger(memoryId) && memoryId > 0 ? { memoryId } : { filePath }),
            ...(typeof params?.section === 'string' && params.section.trim() ? { section: params.section.trim() } : {}),
            ...(typeof params?.note === 'string' && params.note.trim() ? { note: params.note.trim() } : {})
          };
        }
        const res = failIfNotOk(markMemoryDuplicate({ id, target }, { dataDir, actor: 'panel' }));
        broadcastEvolutionUpdated({ action: 'markExternalDuplicate', memoryId: id });
        return res;
      }
      case 'skills.getStatus': {
        // scanHosts：显式扫描外部工具宿主（收归前查看已有技能）；不传时 Claude 未开启且从未生成过就不探测
        const scanHosts = stringList(params?.scanHosts, 'scanHosts');
        if (scanHosts) scanHosts.forEach((h) => requireHost(h));
        return { ok: true, ...getSkillLibraryStatus({ ...hostOpts(), ...(scanHosts ? { scanHosts } : {}) }), cacheNote: CACHE_REBUILD_NOTE };
      }
      case 'skills.setHostEnabled': {
        const host = requireHost(params?.host);
        if (typeof params?.enabled !== 'boolean') throw createInvalidParamsError('参数 enabled 必须为布尔值。');
        failIfNotOk(setSkillHostEnabled(host, params.enabled, hostOpts()));
        // 开启后按自动时机生成（没有热缓存时写入）；关闭后同样按自动时机删除天工生成的副本
        const sync = syncSkillLibrary({ ...hostOpts(), mode: 'auto', hosts: [host] });
        broadcastEvolutionUpdated({ action: 'skillsUpdated', host });
        return { ok: true, host, enabled: params.enabled, sync, status: getSkillLibraryStatus(hostOpts()) };
      }
      case 'skills.generateNow': {
        const hosts = stringList(params?.hosts, 'hosts');
        if (hosts) hosts.forEach((h) => requireHost(h));
        const names = stringList(params?.names, 'names');
        const force = stringList(params?.force, 'force') || [];
        if (params?.confirm !== true) {
          return { ok: false, requiresConfirmation: true, note: CACHE_REBUILD_NOTE };
        }
        const sync = syncSkillLibrary({ ...hostOpts(), mode: 'now', ...(hosts ? { hosts } : {}), ...(names ? { names } : {}), force });
        if (!sync.ok) {
          throw createCodedError(sync.error || '生成技能失败', sync.code || 'SKILL_SYNC_FAILED', sync.code === 'CONFIG_UNREADABLE' ? 409 : 500);
        }
        broadcastEvolutionUpdated({ action: 'skillsUpdated' });
        return { ok: true, sync, status: getSkillLibraryStatus(hostOpts()) };
      }
      case 'skills.adopt': {
        const name = typeof params?.name === 'string' ? params.name.trim() : '';
        if (!name) throw createInvalidParamsError('缺少技能名 name。');
        const hosts = stringList(params?.hosts, 'hosts');
        if (!hosts || hosts.length === 0) throw createInvalidParamsError('至少选择一个来源宿主 hosts。');
        hosts.forEach((h) => requireHost(h));
        if (params?.confirm !== true) {
          return { ok: false, requiresConfirmation: true, note: '收归后这些宿主里的副本改为由天工生成，原副本先备份到天工目录 backups/。' };
        }
        const res = failIfNotOk(adoptHostSkill({ name, hosts, primaryHost: typeof params?.primaryHost === 'string' ? params.primaryHost : '' }, hostOpts()));
        broadcastEvolutionUpdated({ action: 'skillsUpdated', skill: name });
        return { ...res, status: getSkillLibraryStatus(hostOpts()) };
      }
      case 'skills.preview': {
        const name = typeof params?.name === 'string' ? params.name.trim() : '';
        return failIfNotOk(previewSkillForHost({ name, host: requireHost(params?.host) }, hostOpts()));
      }
      case 'rules.getStatus': {
        return { ok: true, ...getResidentRuleStatus(hostOpts()), cacheNote: CACHE_REBUILD_NOTE };
      }
      case 'rules.connect':
      case 'rules.disconnect': {
        const action = method === 'rules.connect' ? 'connect' : 'disconnect';
        const mode = params?.mode === 'now' ? 'now' : 'auto';
        if (params?.confirm !== true) {
          const status = getResidentRuleStatus(hostOpts());
          return {
            ok: false,
            requiresConfirmation: true,
            action,
            // 规则文件是符号链接时实际改的是链接的最终目标
            targetPath: status.writeTarget || status.rulesFilePath,
            line: status.referenceLine,
            note: CACHE_REBUILD_NOTE
          };
        }
        const res = requestResidentRuleChange(action, { ...hostOpts(), mode });
        if (res.result && res.result.ok === false) failIfNotOk(res.result);
        broadcastEvolutionUpdated({ action: 'residentRulesUpdated' });
        return { ...res, status: getResidentRuleStatus(hostOpts()) };
      }
      case 'rules.cancelPending': {
        const res = cancelPendingResidentRuleChange(hostOpts());
        return { ...res, status: getResidentRuleStatus(hostOpts()) };
      }
      default: {
        const handled = await dispatchConsole(method, params);
        if (handled !== null) return handled;
        throw createCodedError(`不支持的桥接方法：${String(method)}`, 'UNKNOWN_METHOD', 400);
      }
    }
  }

  function loadMemory(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) throw createInvalidParamsError('记忆编号 id 必须为正整数。');
    const mem = listProjectMemories({ dataDir, ids: [numId] })[0];
    if (!mem) throw createCodedError(`未找到记忆 #${numId}`, 'NOT_FOUND', 404);
    return mem;
  }

  function enrichMemory(mem) {
    try {
      const { lookup } = ctx.buildWorkspaceMetaContext();
      return ctx.enrichEvolutionWorkspaceMeta(mem, lookup);
    } catch {
      return mem;
    }
  }

  function requireRepoWriteConfirm(mem, params, verb) {
    if (mem.scope !== 'project_shared' || params?.confirmSharedWrite === true) return null;
    return {
      ok: false,
      requiresConfirmation: true,
      targetPath: '.tiangong/memory.json',
      sharedVersion: sharedEditVersion(mem),
      message: `${verb}仓库共享经验会改写仓库文件 .tiangong/memory.json，改动留在工作区由你提交。`
    };
  }

  function changeResult(res) {
    if (!res.ok) {
      throw createCodedError(res.error || '记忆修订失败', res.reason === 'read_only_memory' ? 'READ_ONLY' : 'MEMORY_CHANGE_FAILED', 400);
    }
    broadcastEvolutionUpdated({ action: 'memoryChanged', memoryId: res.memoryId });
    return res;
  }

  async function dispatchConsole(method, params = {}) {
    switch (method) {
      case 'evolution.getConsoleState': {
        const settings = typeof getSettings === 'function' ? getSettings() : null;
        const now = Date.now();
        const ws = typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '';
        const recentSaved = listRecentMemoryRevisions({ dataDir, kind: 'saved', sinceMs: now - RECENT_SAVED_DAYS * DAY_MS, limit: 20, workspaceHash: ws });
        const recentAuto = listRecentMemoryRevisions({ dataDir, kind: 'auto', sinceMs: now - RECENT_AUTO_DAYS * DAY_MS, limit: 30, workspaceHash: ws });
        let externalHints = [];
        try {
          externalHints = listExternalSourceStatuses({ dataDir, adapterOpts })
            .filter((st) => st?.hint?.show)
            .map((st) => ({ sourceId: st.id, label: st.label, projects: st.hint.projects }));
        } catch {
          externalHints = [];
        }
        return {
          ok: true,
          instantMemoryEnabled: settings?.modules?.quotaGuard?.evolution?.instantMemoryEnabled !== false,
          recentSaved,
          recentAuto,
          fileIssues: listMemoryFileIssues(resolveTiangongHomeForData(dataDir)),
          externalHints
        };
      }
      case 'evolution.resyncMemoryFiles': {
        const result = reconcileMemoryFiles({ dataDir });
        if (!result.ok) throw createCodedError('同步未完成，请检查记忆文件和目录权限', 'SYNC_FAILED', 409);
        broadcastEvolutionUpdated({ action: 'memoryChanged' });
        return result;
      }
      case 'evolution.discardMemoryFileEdit': {
        if (params?.confirm !== true) return { ok: false, requiresConfirmation: true };
        const result = discardMemoryFileEdit(Number(params?.id), String(params?.hash || ''), { dataDir });
        if (!result.ok) throw createCodedError(result.message, result.code, 409);
        broadcastEvolutionUpdated({ action: 'memoryChanged', memoryId: result.memoryId });
        return result;
      }
      case 'evolution.getMemoryDetail': {
        const mem = enrichMemory(loadMemory(params?.id));
        let file = null;
        if (mem.sourceType !== 'external' && mem.filePath) {
          const parsed = readMemoryFile(mem.filePath);
          file = parsed?.encodingBlocked ? { exists: true, path: mem.filePath, encodingBlocked: true } : parsed
            ? { exists: true, path: mem.filePath, body: parsed.body, why: parsed.why, howToApply: parsed.howToApply }
            : { exists: false, path: mem.filePath };
        }
        const revisions = listMemoryRevisions(mem.id, { dataDir, limit: 50 }).map((r) => ({
          id: r.id,
          ts: r.ts,
          action: r.action,
          actor: r.actor,
          reason: r.reason,
          rolledBackMs: r.rolledBackMs,
          before: trimSnapshot(r.before),
          after: trimSnapshot(r.after),
          evidence: r.evidence
        }));
        const events = listMemoryEvents(mem.id, { dataDir, limit: 100 });
        let duplicateTarget = null;
        if (mem.duplicateOf?.memoryId) {
          const t = listProjectMemories({ dataDir, ids: [mem.duplicateOf.memoryId] })[0];
          duplicateTarget = t ? { id: t.id, title: t.title, sourceType: t.sourceType, externalRef: t.externalRef } : null;
        }
        return {
          ok: true,
          memory: mem.scope === 'project_shared' ? { ...mem, sharedVersion: sharedEditVersion(mem) } : mem,
          file,
          revisions,
          events,
          duplicateTarget,
          external: mem.sourceType === 'external'
            ? {
                importer: String(mem.sourceEvidence?.importer || ''),
                state: mem.externalState || 'active',
                sourceFile: String(mem.sourceEvidence?.sourceFile || ''),
                path: mem.externalRef,
                projectKey: String(mem.sourceEvidence?.projectKey || '')
              }
            : null
        };
      }
      case 'evolution.editMemory':
      case 'evolution.deleteMemory': {
        const mem = loadMemory(params?.id);
        if (mem.sourceType === 'external') {
          throw createCodedError('外部记忆只读，需要修改时先「转为天工记忆」。', 'READ_ONLY', 400);
        }
        const isDelete = method === 'evolution.deleteMemory';
        const reasonRaw = typeof params?.reason === 'string' && params.reason.trim() ? params.reason.trim() : (isDelete ? '面板删除' : '面板编辑');
        let patch = {};
        if (!isDelete) {
          const checked = validateMemoryPatch({
            reason: reasonRaw,
            ...(params?.title !== undefined ? { title: params.title } : {}),
            ...(params?.body !== undefined ? { body: params.body } : {}),
            ...(params?.why !== undefined ? { why: params.why } : {}),
            ...(params?.howToApply !== undefined ? { howToApply: params.howToApply } : {}),
            ...(params?.description !== undefined ? { description: params.description } : {}),
            ...(params?.type !== undefined ? { type: params.type } : {})
          }, { currentType: mem.memoryType });
          if (!checked.ok) throw createCodedError(checked.message || '修订内容不合法', checked.code || 'INVALID_PARAMS', 400);
          patch = checked.value.patch;
        }
        const confirm = requireRepoWriteConfirm(mem, params, isDelete ? '删除' : '修改');
        if (confirm) return confirm;
        return changeResult(applyMemoryChangeDirect({
          dataDir,
          memoryId: mem.id,
          expectedVersion: params?.sharedVersion,
          action: isDelete ? 'forget' : 'update',
          patch,
          reason: reasonRaw,
          actor: 'panel',
          workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : ''
        }));
      }
      case 'evolution.setMemoryPinned':
      case 'evolution.setMemoryTier': {
        const mem = loadMemory(params?.id);
        let patch;
        let reason;
        if (method === 'evolution.setMemoryPinned') {
          if (typeof params?.pinned !== 'boolean') throw createInvalidParamsError('参数 pinned 必须为布尔值。');
          patch = { pinned: params.pinned };
          reason = params.pinned ? '面板置顶' : '面板取消置顶';
        } else {
          const tier = typeof params?.tier === 'string' ? params.tier.trim() : '';
          if (!SOFT_TIERS.has(tier)) {
            throw createCodedError('面板只能在 T0–T2 之间调整档位；T3、T4 需要走升档提案。', 'INVALID_TIER', 400);
          }
          patch = { tier };
          reason = `面板调整档位：${mem.tier} -> ${tier}`;
        }
        const res = applyMemoryPatch(mem.id, patch, { reason, actor: 'panel', source: 'panel' }, { dataDir });
        if (!res.ok) throw createCodedError(res.message || '更新失败', res.code || 'UPDATE_FAILED', res.code === 'LOCKED' ? 409 : 400);
        broadcastEvolutionUpdated({ action: 'memoryChanged', memoryId: mem.id });
        return { ok: true, memoryId: mem.id, revisionId: res.revisionId, ...patch };
      }
      case 'evolution.rollbackRevision': {
        const revisionId = Number(params?.revisionId);
        if (!Number.isInteger(revisionId) || revisionId <= 0) throw createInvalidParamsError('修订编号 revisionId 必须为正整数。');
        const memId = Number(params?.memoryId);
        if (Number.isInteger(memId) && memId > 0) {
          const mem = listProjectMemories({ dataDir, ids: [memId] })[0];
          if (mem?.scope === 'project_shared') {
            const rev = listMemoryRevisions(memId, { dataDir, limit: 200 }).find((r) => r.id === revisionId);
            const changesContent = rev && CONTENT_KEYS.some((k) => JSON.stringify(rev.before?.[k] ?? null) !== JSON.stringify(rev.after?.[k] ?? null));
            if (!rev || !rev.before || !rev.after || changesContent) {
              throw createCodedError('仓库共享经验的内容以仓库 .tiangong/memory.json 为准，请在仓库里恢复并提交。', 'REPO_SHARED', 400);
            }
          }
        }
        const res = rollbackMemoryRevision(revisionId, { dataDir, actor: 'panel' });
        if (!res.ok) throw createCodedError(res.message || '撤销失败', res.code || 'ROLLBACK_FAILED', res.code === 'LOCKED' ? 409 : 400);
        broadcastEvolutionUpdated({ action: 'memoryChanged', memoryId: res.memoryId });
        return res;
      }
      case 'migration.getStatus': {
        const home = resolveTiangongHomeForData(dataDir);
        // 读取前复核仓库迁移记录：用户已手工处理的冲突与跳过项从记录移除，待补写的排除补写一次
        reconcileRepoMigrationRecords(home, { allowGit: true });
        const status = readMigrationStatus(home);
        const workers = getServiceWorkers() || {};
        const maintainer = typeof workers.evolutionMaintainer?.getStatus === 'function' ? workers.evolutionMaintainer.getStatus() : null;
        let wsLookup = new Map();
        try {
          wsLookup = ctx.buildWorkspaceMetaContext().lookup;
        } catch {
          wsLookup = new Map();
        }
        const repos = Object.entries(status.repos || {}).map(([hash, r]) => ({
          workspaceHash: hash,
          workspaceName: wsLookup.get(hash)?.name || '',
          ...r
        })).sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
        return {
          ok: true,
          evolutionDb: status.evolutionDb,
          product: status.product,
          relocation: status.relocation,
          repos,
          // 天工配置文件 config.json 读不出时由面板提示（天工不改写它，相关开关按读不到处理）
          config: describeTiangongConfig(home),
          maintainer: maintainer ? { productMigration: maintainer.productMigration || null, relocation: maintainer.relocation || null } : null
        };
      }
      case 'migration.acknowledgeRepo': {
        const hash = typeof params?.workspaceHash === 'string' ? params.workspaceHash.trim() : '';
        if (!hash) throw createInvalidParamsError('缺少工作区哈希 workspaceHash。');
        acknowledgeRepoMigration(hash, resolveTiangongHomeForData(dataDir));
        return { ok: true, workspaceHash: hash };
      }
      case 'review.getChecklist': {
        const root = typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()
          ? params.workspaceRoot.trim()
          : (knownRoots()[0] || '');
        if (!root) return { ok: true, workspaceRoot: '', exists: false, sections: [], itemCount: 0 };
        const resolved = resolveReviewChecklistPath(root);
        if (!resolved.path || !resolved.exists) {
          const planned = resolveReviewChecklistPath(root, { forWrite: true });
          return { ok: true, workspaceRoot: root, exists: false, rel: planned.rel, source: '', sections: [], itemCount: 0 };
        }
        let text = '';
        let truncated = false;
        try {
          const buf = readFileSync(resolved.path);
          const decoded = decodeTextFile(buf);
          if (!decoded.ok) throw new Error('清单使用' + describeEncoding(decoded) + '，请另存为 UTF-8');
          // 先按原编码完整解码。面板按 UTF-8 输出预算截断，丢弃末尾不完整的字符。
          const utf8 = Buffer.from(decoded.text);
          truncated = utf8.length > MAX_CHECKLIST_BYTES;
          text = truncated
            ? new TextDecoder('utf-8', { fatal: true }).decode(utf8.subarray(0, MAX_CHECKLIST_BYTES), { stream: true })
            : decoded.text;
        } catch (err) {
          throw createCodedError(`读取审查清单失败：${String(err?.message || err)}`, 'READ_FAILED', 500);
        }
        const sections = parseChecklistText(text);
        return {
          ok: true,
          workspaceRoot: root,
          exists: true,
          path: resolved.path,
          rel: resolved.rel,
          source: resolved.source,
          sections,
          itemCount: sections.reduce((n, sec) => n + sec.items.length, 0),
          truncated
        };
      }
      default:
        return null;
    }
  }

  /**
   * 技能草案批准进技能库后：按自动时机生成到已启用的宿主（有热缓存时记为待生成）
   */
  function afterSkillDraftApproved(skillName) {
    try {
      return syncSkillLibrary({ ...hostOpts(), mode: 'auto', names: [skillName] });
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  return {
    handles: (method) => METHOD_SET.has(method),
    dispatch,
    afterSkillDraftApproved
  };
}
