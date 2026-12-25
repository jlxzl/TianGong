/**
 * 天工（TianGong）跨宿主会话驱动接口（HostSessionDriver）与 Antigravity 默认实现
 *
 * 职责边界：
 * 仅暴露 3 个宿主薄原语，彻底将蓝图调度状态机与宿主私有 API 解耦：
 * 1. getSessionHealth(conversationId)：读取目标会话运行态、是否彻底空闲、上下文水位、压缩次数与模型
 * 2. listActiveChildren(conversationId)：核验目标会话是否存在仍在途的业务 worker 或非系统子会话
 * 3. spawnSession({ workspaceRoot, projectId, model, title, prompt, tags, timeoutMs })：
 *    在本机受信任服务上单次创建全新干净会话，严格区分明确拒收（rejected）与结果不明（unconfirmed），绝不重复发送 CreateConversation
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  getAntigravityRoot,
  isSwarmSystemRoleName,
  readConversationFamilySummaries,
  readConversationSummaries,
  readLatestGeneration
} from './antigravity-db.mjs';
import { prepareEvolveAgentApi } from './evolve-agent-api.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { resolveSafeLsOrigin } from './quota-sampler.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { countTranscriptCompactions, inspectSwarmBusinessWorkers } from './session-health.mjs';

const DEFAULT_CREATE_TIMEOUT_MS = 15_000;
const DEFAULT_LIST_TIMEOUT_MS = 6_000;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function conversationIdOf(value, projectId) {
  const sources = [value, value?.conversation, value?.metadata].filter(isPlainObject);
  if (projectId) {
    if (sources.some((s) => [s.projectId, s.project_id].some((id) => id != null && id !== projectId))) {
      return '';
    }
  }
  for (const s of sources) {
    const id = String(s.conversationId || s.conversation_id || s.id || '').trim();
    if (isSafeConversationId(id) && !detectCredentialLabel(id)) return id;
  }
  return '';
}

async function callLocalConversationService(origin, csrfToken, method, body, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_CREATE_TIMEOUT_MS
} = {}) {
  try {
    const res = await fetchImpl(`${origin}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, status: res.status, issue: 'empty_response', rejected: res.status >= 400 && res.status < 500 };
    }
    if (contentType.includes('text/html') || /^<!doctype html|^<html/i.test(trimmed)) {
      return { ok: false, status: res.status, issue: 'html_response', rejected: true };
    }
    let json = null;
    try {
      json = JSON.parse(trimmed);
    } catch {
      return { ok: false, status: res.status, issue: 'non_json', rejected: res.status >= 400 && res.status < 500 };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, json, issue: 'http_error', rejected: res.status >= 400 && res.status < 500 };
    }
    if (isPlainObject(json) && json.error) {
      return { ok: false, status: res.status, json, issue: 'host_error', rejected: true };
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      issue: isTimeout ? 'timeout' : 'connection_failed',
      rejected: false,
      message: redactCredentialText(err?.message || err)
    };
  }
}

async function findCreatedByTag(origin, csrfToken, { tag, projectId }, { fetchImpl } = {}) {
  if (!tag) return '';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 400));
    const listRes = await callLocalConversationService(
      origin,
      csrfToken,
      'ListConversations',
      { pageSize: 10, tags: [tag], includeArchived: false },
      { fetchImpl, timeoutMs: DEFAULT_LIST_TIMEOUT_MS }
    );
    if (!listRes.ok || !isPlainObject(listRes.json)) continue;
    const rows = Array.isArray(listRes.json.conversations) ? listRes.json.conversations : [];
    const matches = rows.filter((row) => {
      const tags = Array.isArray(row?.tags) ? row.tags : Array.isArray(row?.metadata?.tags) ? row.metadata.tags : [];
      return tags.includes(tag);
    });
    if (matches.length === 1) return conversationIdOf(matches[0], projectId);
    if (matches.length > 1) return '';
  }
  return '';
}

/**
 * 创建 Antigravity 宿主会话驱动实例
 */
export function createAntigravitySessionDriver({
  env = process.env,
  lsAddress,
  csrfToken,
  fetchImpl = globalThis.fetch,
  runAgentApi,
  appDataDir,
  dataDir
} = {}) {
  return {
    kind: 'antigravity',

    /**
     * 原语 1：读取会话健康与空闲状态（对 DB 缺失、锁忙、损坏或行缺席严格 Fail-Closed，绝不猜旧会话已空闲）
     */
    getSessionHealth(conversationId, { now = Date.now() } = {}) {
      if (!isSafeConversationId(conversationId)) {
        return { checked: false, exists: false, isRunning: false, notFullyIdle: false, killed: false, isIdle: false, ctxTokens: 0, compactionCount: 0, model: '' };
      }
      const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
      let dbOk = false;
      try {
        dbOk = Boolean(existsSync(dbPath) && requirePlainPath(dbPath, { optional: true }));
      } catch {
        dbOk = false;
      }
      const rows = dbOk
        ? readConversationSummaries({
            appDataDir,
            conversationIds: [conversationId],
            limit: 5
          })
        : [];
      const row = Array.isArray(rows) ? rows.find((r) => r.conversationId === conversationId) : null;
      const latestGen = readLatestGeneration(conversationId, { appDataDir });
      const compactionCount = countTranscriptCompactions(conversationId, { appDataDir, dataDir, now });
      const model = detectCredentialLabel(latestGen?.modelName)
        ? ''
        : redactCredentialText(latestGen?.normalizedModel || latestGen?.modelName || '');

      if (!dbOk || !row) {
        return {
          checked: false,
          exists: false,
          isRunning: false,
          notFullyIdle: false,
          killed: false,
          isIdle: false,
          ctxTokens: Number(latestGen?.ctxTokens || 0),
          compactionCount,
          model
        };
      }
      const isRunning = Boolean(row.isRunning);
      const notFullyIdle = Boolean(row.notFullyIdle);
      const killed = Boolean(row.killed);
      const isIdle = killed || (!isRunning && !notFullyIdle);
      return {
        checked: true,
        exists: true,
        isRunning,
        notFullyIdle,
        killed,
        isIdle,
        projectId: String(row.projectId || '').trim(),
        ctxTokens: Number(latestGen?.ctxTokens || 0),
        compactionCount,
        model
      };
    },

    /**
     * 原语 2：查询目标会话是否仍有在途业务 worker 或非系统子会话（DB 不可读或锚点行缺席时 Fail-Closed 标 unknown:true）
     */
    listActiveChildren(conversationId) {
      if (!isSafeConversationId(conversationId)) {
        return { unknown: true, activeWorkers: [], activeSubsessions: [] };
      }
      const workers = inspectSwarmBusinessWorkers(conversationId, { appDataDir });
      const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
      let dbOk = false;
      try {
        dbOk = Boolean(existsSync(dbPath) && requirePlainPath(dbPath, { optional: true }));
      } catch {
        dbOk = false;
      }
      const family = dbOk
        ? readConversationFamilySummaries(conversationId, {
            appDataDir,
            maxAncestorHops: 0,
            maxDescendantDepth: 16
          })
        : [];
      const hasAnchor = Array.isArray(family) && family.some((row) => row.conversationId === conversationId);
      if (!dbOk || !hasAnchor) {
        return {
          unknown: true,
          activeWorkers: workers.activeWorkers || [],
          activeSubsessions: []
        };
      }
      const activeSubsessions = family
        .filter((row) => row.conversationId !== conversationId && !row.killed && !isSwarmSystemRoleName(row.agentName) && (row.isRunning || row.notFullyIdle))
        .map((row) => ({
          conversationId: row.conversationId,
          agentName: String(row.agentName || '').trim()
        }));
      return {
        unknown: Boolean(workers.unknown),
        activeWorkers: workers.activeWorkers || [],
        activeSubsessions
      };
    },

    /**
     * 只读防重回查：仅供崩溃恢复期按既有 uniqueTag 查询是否已建出新会话，绝不触发 CreateConversation
     */
    async probeSpawnedByTag({ uniqueTag = '', projectId = '' } = {}) {
      const tag = String(uniqueTag || '').trim();
      const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
      const rawAddr = String(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
      const origin = resolveSafeLsOrigin(rawAddr);
      if (!tag || !token || !origin) {
        return { ok: false, found: false, conversationId: '', issue: 'unavailable' };
      }
      const resolvedProjectId = String(projectId || env?.ANTIGRAVITY_PROJECT_ID || '').trim();
      const probe = await callLocalConversationService(
        origin,
        token,
        'ListConversations',
        { pageSize: 10, tags: [tag], includeArchived: false },
        { fetchImpl, timeoutMs: DEFAULT_LIST_TIMEOUT_MS }
      );
      if (!probe.ok || !isPlainObject(probe.json)) {
        return { ok: false, found: false, conversationId: '', issue: probe.issue || 'probe_failed' };
      }
      const rows = Array.isArray(probe.json.conversations) ? probe.json.conversations : [];
      const existing = rows.filter((row) => {
        const rowTags = Array.isArray(row?.tags) ? row.tags : Array.isArray(row?.metadata?.tags) ? row.metadata.tags : [];
        return rowTags.includes(tag);
      });
      if (existing.length === 1) {
        const existingId = conversationIdOf(existing[0], resolvedProjectId);
        if (existingId) return { ok: true, found: true, conversationId: existingId };
        return { ok: false, found: false, ambiguous: true, conversationId: '', issue: 'project_mismatch' };
      }
      if (existing.length > 1) {
        return { ok: false, found: false, ambiguous: true, conversationId: '', issue: 'duplicate_tag' };
      }
      return { ok: true, found: false, conversationId: '' };
    },

    /**
     * 原语 3：在本机受信任 Antigravity 服务上单次创建全新干净会话
     */
    async spawnSession({
      projectId = '',
      model = '',
      title = '',
      prompt = '',
      tags = [],
      uniqueTag = '',
      timeoutMs = DEFAULT_CREATE_TIMEOUT_MS
    } = {}) {
      const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
      const rawAddr = String(lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
      if (!token) {
        return { ok: false, unconfirmed: false, code: 'MISSING_CSRF_TOKEN', message: '缺少本机 Antigravity CSRF 凭据，无法自动拉起新会话' };
      }
      const origin = resolveSafeLsOrigin(rawAddr);
      if (!origin) {
        return { ok: false, unconfirmed: false, code: 'UNSAFE_LS_ORIGIN', message: '本机 Antigravity 服务地址不在安全环回白名单内' };
      }
      if (!prompt || !String(prompt).trim()) {
        return { ok: false, unconfirmed: false, code: 'EMPTY_PROMPT', message: '新会话冷启动引导词为空' };
      }

      const resolvedProjectId = String(projectId || env?.ANTIGRAVITY_PROJECT_ID || '').trim();
      const finalTags = [...new Set([...(Array.isArray(tags) ? tags : []), uniqueTag].map((t) => String(t || '').trim()).filter(Boolean))];

      // 先回查唯一防重 tag，若已由前次超时请求创建成功则直接认领，绝不二次 CreateConversation
      if (uniqueTag) {
        const probe = await callLocalConversationService(
          origin,
          token,
          'ListConversations',
          { pageSize: 10, tags: [uniqueTag], includeArchived: false },
          { fetchImpl, timeoutMs: DEFAULT_LIST_TIMEOUT_MS }
        );
        if (probe.ok && isPlainObject(probe.json)) {
          const rows = Array.isArray(probe.json.conversations) ? probe.json.conversations : [];
          const existing = rows.filter((row) => {
            const rowTags = Array.isArray(row?.tags) ? row.tags : Array.isArray(row?.metadata?.tags) ? row.metadata.tags : [];
            return rowTags.includes(uniqueTag);
          });
          if (existing.length > 1) {
            return {
              ok: false,
              unconfirmed: true,
              code: 'DUPLICATE_TAG_CONVERSATIONS',
              message: `按唯一防重标签 ${uniqueTag} 回查命中 ${existing.length} 个会话，为防重复建会已停止创建`
            };
          }
          if (existing.length === 1) {
            const existingId = conversationIdOf(existing[0], resolvedProjectId);
            if (existingId) {
              return { ok: true, unconfirmed: false, alreadyExisted: true, conversationId: existingId };
            }
            return {
              ok: false,
              unconfirmed: true,
              code: 'TAG_PROJECT_MISMATCH',
              message: `按唯一防重标签 ${uniqueTag} 命中会话但项目标识或 ID 无法核实，已停止二次创建`
            };
          }
        } else if (probe.issue === 'html_response') {
          // Windows 桌面版部分端口直连 ConversationService 返回 HTML 时，回落官方 language_server.exe agentapi
          if (!resolvedProjectId || !model) {
            return {
              ok: false,
              unconfirmed: false,
              code: 'AGENTAPI_CONTEXT_INCOMPLETE',
              message: '宿主接口返回 HTML 且缺少明确的 projectId 或 model，无法经 agentapi 安全创建新会话'
            };
          }
          const agentApi = await prepareEvolveAgentApi({
            env,
            origin,
            token,
            model,
            projectId: resolvedProjectId,
            fetchImpl,
            runAgentApi
          });
          if (agentApi?.issue) {
            return { ok: false, unconfirmed: false, code: agentApi.issue.toUpperCase(), message: `agentapi 预检未通过：${agentApi.issue}` };
          }
          const created = await agentApi.create({
            title: String(title || '天工工程续跑').trim(),
            prompt: [{ text: String(prompt) }]
          });
          if (created.ok && created.json?.conversationId) {
            return { ok: true, unconfirmed: false, conversationId: created.json.conversationId };
          }
          return {
            ok: false,
            unconfirmed: true,
            code: 'SPAWN_UNCONFIRMED',
            message: 'agentapi 创建请求未取得确认回执，为防双会话已停止重试'
          };
        } else {
          // 防重预检失败时绝不盲目穿透到 CreateConversation
          return {
            ok: false,
            unconfirmed: !probe.rejected,
            code: `PREFLIGHT_${String(probe.issue || 'FAILED').toUpperCase()}`,
            message: probe.message || `防重预检 ListConversations 失败（${probe.issue || probe.status}），已取消创建`
          };
        }
      }

      const body = {
        title: String(title || '天工工程续跑').trim(),
        tags: finalTags,
        prompt: [{ text: String(prompt) }]
      };
      if (model) body.model = String(model).trim();
      if (resolvedProjectId) body.projectId = resolvedProjectId;

      const createRes = await callLocalConversationService(origin, token, 'CreateConversation', body, {
        fetchImpl,
        timeoutMs
      });
      if (createRes.ok) {
        const newId = conversationIdOf(createRes.json, resolvedProjectId);
        if (newId) {
          return { ok: true, unconfirmed: false, conversationId: newId };
        }
        // 成功但响应未直接带 ID，按唯一 tag 回查
        const found = await findCreatedByTag(origin, token, { tag: uniqueTag, projectId: resolvedProjectId }, { fetchImpl });
        if (found) return { ok: true, unconfirmed: false, conversationId: found };
        return { ok: false, unconfirmed: true, code: 'SPAWN_ID_UNCONFIRMED', message: '创建接口已响应但未能回查到唯一会话 ID' };
      }

      if (createRes.rejected) {
        return {
          ok: false,
          unconfirmed: false,
          code: `CREATE_${String(createRes.issue || 'REJECTED').toUpperCase()}`,
          message: createRes.message || `宿主明确拒绝创建新会话（${createRes.issue || createRes.status}）`
        };
      }

      // 超时或连接中断：尝试按唯一 tag 回查；仍查不到时标注 unconfirmed，绝不重复发送 CreateConversation
      const recovered = await findCreatedByTag(origin, token, { tag: uniqueTag, projectId: resolvedProjectId }, { fetchImpl });
      if (recovered) {
        return { ok: true, unconfirmed: false, recoveredByTag: true, conversationId: recovered };
      }
      return {
        ok: false,
        unconfirmed: true,
        code: `CREATE_${String(createRes.issue || 'UNCONFIRMED').toUpperCase()}`,
        message: createRes.message || '创建新会话请求超时或连接中断，状态未确认，已停止自动重试'
      };
    }
  };
}
