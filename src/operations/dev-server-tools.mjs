/**
 * 天工（TianGong）开发服务器协同工具共享操作层
 *
 * 这里同时给出两个宿主需要的全部内容，且只有这一份实现：
 * - createDevServerToolSpecs(client)：5 个 dev_server_* 工具的名字、标题、描述、JSON Schema 入参与 run 执行函数
 *   （不依赖 MCP SDK、不依赖 zod、不 import src/sidecar/**）
 * - 门控、请求体组装、结果整形与全部文本格式化：Antigravity 的 MCP 适配层与 DSH 宿主原生工具共用
 *
 * 宿主注入的 client 只暴露一个窄接口：
 * - client.request(path, { method, body }) → { ok, data }
 *   AG 侧由 src/mcp/server.mjs 用 sidecarRequestFn 实现；DSH 侧后续用 supervisor 实现。
 *   传输层细节（dataDir、HTTP 超时预算）由宿主执行器负责，共享层只描述业务参数。
 *
 * run(args, { dataDir }) 返回：
 * - 成功：{ ok: true, text, structured }
 * - 失败：{ ok: false, text, structured }（structured 供 MCP 的 structuredContent 与 DSH 的输出契约使用）
 * text 与 src/mcp/server.mjs 重构前的输出逐字一致；调用方必须传入独立 dataDir，禁止落到本机真实插件数据目录。
 */

import { loadSettings } from '../core/settings.mjs';
import {
  classifyDevServerLogAlert,
  estimateTokens,
  normalizePositiveInt,
  sanitizeTerminalText
} from '../core/cli-contract.mjs';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { neutralizeUntrustedFenceTags, wrapUntrustedContent } from '../core/untrusted-fence.mjs';
import { assertSafeServerInput, inspectServerPayload } from '../modules/dev-servers/credentials.mjs';

export const DEV_SERVER_TOOLS_DISABLED_MESSAGE = '天工服务器管理 Agent 协同工具当前未开启，请在左侧栏天工面板中启用。';

const DEFAULT_LOG_BODY_MAX_CHARS = 6000;
const DEFAULT_LOG_LINE_MAX_CHARS = 320;
const DEFAULT_LOG_MAX_PINNED_ALERTS = 12;
const DEFAULT_LIST_MAX_DETECTED = 10;
const DEFAULT_LIST_MAX_OTHER_RUNNING = 8;

/**
 * 开发服务器协同工具开关门控：总开关、开发服务器模块与 Agent 协同开关全部开启时放行
 * 返回 MCP 形状的 { allowed, settings, response }，共享层再由 toRunResult 转成中性结果
 */
export function checkDevServerAgentToolsEnabled(dataDir) {
  const settings = loadSettings({ dataDir });
  const devServers = settings?.modules?.devServers;
  if (!settings?.enabled || !devServers?.enabled || !devServers?.agentToolsEnabled) {
    return {
      allowed: false,
      settings,
      response: {
        isError: true,
        content: [{ type: 'text', text: DEV_SERVER_TOOLS_DISABLED_MESSAGE }],
        structuredContent: { code: 'AGENT_TOOLS_DISABLED' }
      }
    };
  }
  return { allowed: true, settings, response: null };
}

/**
 * 把 Sidecar 失败响应整形成中性失败结果；文案与结构化错误码与重构前一致
 */
function sidecarErrorResult(res, fallbackMessage = 'Sidecar 请求失败', extraStructured = {}) {
  const code = res?.code || res?.data?.code || 'SIDECAR_ERROR';
  const error = res?.error || res?.data?.error || fallbackMessage;
  return failureResult(error, {
    ...extraStructured,
    code,
    error
  });
}

function limitedServerText(value, maxChars) {
  const text = redactCredentialText(sanitizeTerminalText(value, { singleLine: true }));
  return sanitizeTerminalText(text, { singleLine: true, maxChars });
}

function formatSingleLogLine(line, maxLineChars = DEFAULT_LOG_LINE_MAX_CHARS) {
  const seq = line?.seq ?? '?';
  const stream = sanitizeTerminalText(line?.stream || 'stdout', { singleLine: true }) || 'stdout';
  const text = limitedServerText(line?.text, maxLineChars);
  return `#${seq} [${stream}] ${text}`;
}

/**
 * 格式化 dev_server_list 紧凑摘要：异常/崩溃服务永远置顶免截断，其余按预算紧凑排列
 */
export function formatDevServerListSummary(payload, opts = {}) {
  payload = inspectServerPayload(payload).value;
  const maxDetected = normalizePositiveInt(opts.maxDetected, DEFAULT_LIST_MAX_DETECTED);
  const maxOther = normalizePositiveInt(opts.maxOtherRunning, DEFAULT_LIST_MAX_OTHER_RUNNING);

  const workspaceRoot = sanitizeTerminalText(payload?.workspaceRoot || '', { singleLine: true });
  const servers = Array.isArray(payload?.servers) ? payload.servers : [];
  const detected = Array.isArray(payload?.detected) ? payload.detected : [];
  const otherRunning = Array.isArray(payload?.otherRunning) ? payload.otherRunning : [];

  const runningCount = servers.filter((s) => s?.status === 'running' || s?.status === 'attached').length;
  const alertServers = servers.filter((s) => s?.status === 'crashed' || Boolean(s?.error));
  const normalServers = servers.filter((s) => !(s?.status === 'crashed' || Boolean(s?.error)));

  const lines = [];
  if (servers.length === 0) {
    lines.push(`工作区 ${workspaceRoot}：暂无已配置开发服务器`);
  } else {
    lines.push(
      `工作区 ${workspaceRoot}：共 ${servers.length} 个服务（运行中 ${runningCount}` +
      `${alertServers.length > 0 ? `，异常 ${alertServers.length}` : ''}）`
    );
  }

  // 异常/崩溃服务永远位于预算外置顶展示，防止被大列表淹没
  if (alertServers.length > 0) {
    lines.push(`[异常告警 · 免截断 ${alertServers.length} 项]`);
    for (const s of alertServers) {
      const name = sanitizeTerminalText(s?.name || 'unknown', { singleLine: true });
      const status = sanitizeTerminalText(s?.status || 'crashed', { singleLine: true });
      const port = s?.actualPort ? `:${s.actualPort}` : (s?.configuredPort ? `:cfg ${s.configuredPort}` : '');
      const errMsg = limitedServerText(s?.error || '进程异常退出，请调用 dev_server_logs 查看错误输出', 200);
      lines.push(`! ${name} | ${status}${port} | ${errMsg}`);
    }
  }

  if (normalServers.length > 0) {
    for (const s of normalServers) {
      const name = sanitizeTerminalText(s?.name || 'unknown', { singleLine: true });
      const status = sanitizeTerminalText(s?.status || 'stopped', { singleLine: true });
      const endpoint = s?.url
        ? sanitizeTerminalText(s.url, { singleLine: true })
        : (s?.actualPort ? `:${s.actualPort}` : (s?.configuredPort ? `cfg:${s.configuredPort}` : '-'));
      const src = s?.source ? ` | ${sanitizeTerminalText(s.source, { singleLine: true })}` : '';
      lines.push(`- ${name} | ${status} | ${endpoint}${src}`);
    }
  }

  if (detected.length > 0) {
    const shown = detected.slice(0, maxDetected).map((d) => sanitizeTerminalText(d?.name || 'unknown', { singleLine: true }));
    const extra = detected.length > maxDetected ? `（其余 ${detected.length - maxDetected} 项已省略）` : '';
    lines.push(`自动探测候选（${detected.length}）：${shown.join('、')}${extra}`);
  }

  if (otherRunning.length > 0) {
    const shown = otherRunning.slice(0, maxOther).map((s) => {
      const name = sanitizeTerminalText(s?.name || 'unknown', { singleLine: true });
      const port = s?.actualPort ? `:${s.actualPort}` : '';
      return `${name}${port}`;
    });
    const extra = otherRunning.length > maxOther ? `（其余 ${otherRunning.length - maxOther} 项已省略）` : '';
    lines.push(`其他工作区运行中（${otherRunning.length}）：${shown.join('、')}${extra}`);
  }

  const rawGroups = payload?.groups && typeof payload.groups === 'object' && !Array.isArray(payload.groups)
    ? payload.groups
    : {};
  const groupEntries = Object.entries(rawGroups).filter(
    ([gName, members]) => gName && Array.isArray(members) && members.length > 0
  );
  if (groupEntries.length > 0) {
    const formattedGroups = groupEntries.map(([gName, members]) => {
      const safeGroup = sanitizeTerminalText(gName, { singleLine: true });
      const safeMembers = members.map((m) => sanitizeTerminalText(m, { singleLine: true })).join(',');
      return `${safeGroup}[${safeMembers}]`;
    });
    lines.push(`服务组（${groupEntries.length}）：${formattedGroups.join('；')}`);
  }

  return lines.join('\n');
}

/**
 * 格式化 dev_server_logs 紧凑摘要与预算账本：
 * - 常规日志按字符预算优先保留最新尾部，并输出显式省略账本
 * - stderr 与高置信报错行在预算之外置顶保底，绝不因日志刷屏被截断丢失
 */
export function formatDevServerLogsResult(payload, opts = {}) {
  payload = inspectServerPayload(payload).value;
  const maxBodyChars = normalizePositiveInt(opts.maxBodyChars, DEFAULT_LOG_BODY_MAX_CHARS);
  const maxLineChars = normalizePositiveInt(opts.maxLineChars, DEFAULT_LOG_LINE_MAX_CHARS);
  const maxPinnedAlerts = normalizePositiveInt(opts.maxPinnedAlerts, DEFAULT_LOG_MAX_PINNED_ALERTS);

  const name = sanitizeTerminalText(payload?.name || 'unknown', { singleLine: true }) || 'unknown';
  const status = sanitizeTerminalText(payload?.status || 'stopped', { singleLine: true }) || 'stopped';
  const url = sanitizeTerminalText(payload?.url || '', { singleLine: true });
  const rawLines = Array.isArray(payload?.lines) ? payload.lines : [];
  const nextSeq = payload?.nextSeq ?? 1;
  const totalBuffered = payload?.totalBuffered ?? rawLines.length;

  const enriched = rawLines.map((line, index) => {
    const cls = classifyDevServerLogAlert(line);
    const formatted = formatSingleLogLine(line, maxLineChars);
    return {
      index,
      line,
      formatted,
      isAlert: cls.isAlert,
      priority: cls.priority
    };
  });

  const allAlerts = enriched.filter((item) => item.isAlert);
  const alertCount = allAlerts.length;

  const header = neutralizeUntrustedFenceTags(
    `[${name}] 状态：${status}${url ? `（${url}）` : ''}，返回 ${rawLines.length} 条日志` +
    `${alertCount > 0 ? `（含告警 ${alertCount} 条）` : ''}（nextSeq=${nextSeq}，缓冲共 ${totalBuffered} 条）`
  );

  if (rawLines.length === 0) {
    return {
      text: `${header}\n（暂无匹配日志）`,
      alertCount: 0,
      omittedCount: 0,
      budgetApplied: false
    };
  }

  // 从尾部向前按常规预算选取最新日志（至少保留最后 1 条）
  const keptTail = [];
  let usedChars = 0;
  for (let i = enriched.length - 1; i >= 0; i -= 1) {
    const entry = enriched[i];
    const lineCost = entry.formatted.length + (keptTail.length > 0 ? 1 : 0);
    if (keptTail.length > 0 && usedChars + lineCost > maxBodyChars) {
      break;
    }
    keptTail.push(entry);
    usedChars += lineCost;
  }
  keptTail.reverse();

  const omittedCount = enriched.length - keptTail.length;
  const budgetApplied = omittedCount > 0;

  // 只要发生预算裁剪或总日志超过 8 条，即在预算外置顶关键告警区，确保报错零丢失且短日志不重复刷屏
  const bodySections = [];
  if (alertCount > 0 && (budgetApplied || rawLines.length > 8)) {
    // 优先保留最新高优先级报错（priority=2），再由最新 stderr（priority=1）补满上限
    const highAlerts = allAlerts.filter((a) => a.priority >= 2);
    const stdErrAlerts = allAlerts.filter((a) => a.priority === 1);
    const picked = [];
    if (highAlerts.length >= maxPinnedAlerts) {
      picked.push(...highAlerts.slice(-maxPinnedAlerts));
    } else {
      picked.push(...highAlerts);
      const remain = maxPinnedAlerts - picked.length;
      if (remain > 0 && stdErrAlerts.length > 0) {
        picked.push(...stdErrAlerts.slice(-remain));
      }
    }
    picked.sort((a, b) => a.index - b.index);

    const pinnedLabel = alertCount > picked.length
      ? `[告警保底 · 免截断 已置顶最新 ${picked.length}/${alertCount} 条关键告警]`
      : `[告警保底 · 免截断 共 ${picked.length} 条]`;
    bodySections.push(pinnedLabel);
    bodySections.push(picked.map((item) => item.formatted).join('\n'));
  }

  if (budgetApplied) {
    const omittedText = enriched.slice(0, omittedCount).map((e) => e.formatted).join('\n');
    const savedTokens = estimateTokens(omittedText);
    bodySections.push(
      `[预算账本] 常规区展示最新 ${keptTail.length}/${rawLines.length} 条` +
      `（已省略较早 ${omittedCount} 条，约省 ${savedTokens} tokens；可用 sinceSeq / grep 或缩小 tail 精准拉取）`
    );
  }

  bodySections.push(keptTail.map((item) => item.formatted).join('\n'));

  // 在预算截断与告警置顶完成后整体包裹不可信围栏，保证闭合标签完整且避免日志内容突破隔离
  const fencedBody = wrapUntrustedContent(bodySections.join('\n'), {
    source: `dev-server:${name}`
  });

  return {
    text: `${header}\n${fencedBody}`,
    alertCount,
    omittedCount,
    budgetApplied
  };
}

export function formatDevServerLogsSummary(payload, opts = {}) {
  return formatDevServerLogsResult(payload, opts).text;
}

function successResult(text, structured) {
  return { ok: true, text, structured };
}

function failureResult(text, structured) {
  return { ok: false, text, structured };
}

/**
 * 把 MCP 形状的门控结果（content / structuredContent / isError）转成中性结果
 */
function toRunResult(mcpResult) {
  const text = Array.isArray(mcpResult?.content) ? String(mcpResult.content[0]?.text ?? '') : '';
  return failureResult(text, mcpResult?.structuredContent);
}

function requireDataDir(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new Error('开发服务器工具运行必须提供独立 dataDir');
  }
}

function invalidParams(text) {
  return failureResult(text, { code: 'INVALID_PARAMS' });
}

// dev_server_configure 的服务配置：与原 zod 语义一致（字段顺序、必填、枚举、上下限、可空）
const SERVER_CONFIG_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    runtimeExecutable: { type: 'string' },
    runtimeArgs: { type: 'array', items: { type: 'string' } },
    cwd: { type: 'string' },
    port: { type: ['integer', 'null'], minimum: 1, maximum: 65535 },
    autoPort: { type: 'boolean' },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    url: { type: 'string' },
    autoVerify: { type: 'boolean' },
    dependsOn: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 16 },
    readyCheck: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['http', 'logRegex'] },
        path: { type: 'string', minLength: 1, maxLength: 256 },
        expectStatus: {
          type: 'array',
          items: { type: 'integer', minimum: 100, maximum: 599 },
          minItems: 2,
          maxItems: 2
        },
        pattern: { type: 'string', minLength: 1, maxLength: 256 },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 120 }
      },
      required: ['type']
    },
    autoRestart: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        maxRetries: { type: 'integer', minimum: 0, maximum: 10 },
        backoffMs: { type: 'integer', minimum: 100, maximum: 60000 },
        maxBackoffMs: { type: 'integer', minimum: 500, maximum: 300000 }
      },
      required: ['enabled']
    }
  },
  required: ['name']
});

const LIST_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    workspaceRoot: { type: 'string', minLength: 1 },
    includeDetected: { type: 'boolean' }
  },
  required: ['workspaceRoot'],
  additionalProperties: false
});

const CONFIGURE_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    workspaceRoot: { type: 'string', minLength: 1 },
    action: { type: 'string', enum: ['upsert', 'delete'] },
    target: { type: 'string', enum: ['launch.json', 'private'] },
    name: { type: 'string' },
    config: SERVER_CONFIG_PARAMETERS
  },
  required: ['workspaceRoot'],
  additionalProperties: false
});

const START_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    workspaceRoot: { type: 'string', minLength: 1 },
    name: { type: 'string', minLength: 1 },
    group: { type: 'string', minLength: 1 },
    restart: { type: 'boolean' },
    waitForReady: { type: 'boolean' },
    timeoutSec: { type: 'integer', minimum: 5, maximum: 120 },
    env: { type: 'object', additionalProperties: { type: 'string' } }
  },
  required: ['workspaceRoot'],
  additionalProperties: false
});

const STOP_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    workspaceRoot: { type: 'string', minLength: 1 },
    name: { type: 'string' },
    group: { type: 'string', minLength: 1 },
    all: { type: 'boolean' }
  },
  required: ['workspaceRoot'],
  additionalProperties: false
});

const LOGS_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    workspaceRoot: { type: 'string', minLength: 1 },
    name: { type: 'string', minLength: 1 },
    tail: { type: 'integer', minimum: 1, maximum: 500 },
    sinceSeq: { type: 'integer', minimum: 0 },
    stream: { type: 'string', enum: ['all', 'stdout', 'stderr'] },
    grep: { type: 'string' }
  },
  required: ['workspaceRoot', 'name'],
  additionalProperties: false
});

/**
 * 五个开发服务器协同工具的中性契约：JSON Schema 入参 + run 执行函数
 * 描述、默认值、字段顺序与必填项与 src/mcp/server.mjs 重构前逐字一致。
 */
export function createDevServerToolSpecs(client) {
  if (!client || typeof client.request !== 'function') {
    throw new TypeError('createDevServerToolSpecs 需要提供实现 request(path, { method, body }) 的宿主执行器');
  }

  return Object.freeze([
    Object.freeze({
      name: 'dev_server_list',
      title: '列出开发服务器',
      description: '列出指定工作区已配置的本地开发服务器、运行状态、可选自动探测候选及其他工作区运行中服务。',
      parameters: LIST_PARAMETERS,
      async run(args, { dataDir } = {}) {
        requireDataDir(dataDir);
        const gate = checkDevServerAgentToolsEnabled(dataDir);
        if (!gate.allowed) return toRunResult(gate.response);

        const res = await client.request('/servers/list', {
          method: 'POST',
          body: {
            workspaceRoot: args.workspaceRoot,
            includeDetected: Boolean(args.includeDetected)
          }
        });

        if (!res?.ok || res?.data?.ok === false) {
          if (res?.code === 'SIDECAR_UNAVAILABLE') {
            const message = res.error || '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。';
            return successResult(message, {
              workspaceRoot: args.workspaceRoot,
              sidecarReady: false,
              servers: [],
              detected: [],
              otherRunning: [],
              groups: {},
              code: 'SIDECAR_UNAVAILABLE',
              error: message
            });
          }
          return sidecarErrorResult(res, '查询工作区开发服务器失败');
        }

        const data = res.data && typeof res.data === 'object' ? res.data : {};
        const servers = Array.isArray(data.servers) ? data.servers : [];
        const groups = data.groups && typeof data.groups === 'object' && !Array.isArray(data.groups)
          ? data.groups
          : {};
        const payload = {
          workspaceRoot: data.workspaceRoot || args.workspaceRoot,
          sidecarReady: true,
          servers,
          detected: Array.isArray(data.detected) ? data.detected : [],
          otherRunning: Array.isArray(data.otherRunning) ? data.otherRunning : [],
          groups,
          ...(data.groupSources && typeof data.groupSources === 'object' ? { groupSources: data.groupSources } : {}),
          alertServersCount: servers.filter((s) => s?.status === 'crashed' || Boolean(s?.error)).length
        };
        return successResult(formatDevServerListSummary(payload), payload);
      }
    }),
    Object.freeze({
      name: 'dev_server_configure',
      title: '配置开发服务器',
      description: '新增、更新或删除指定工作区的本地开发服务器配置（.tiangong/launch.json 或本机私密配置；.claude/launch.json 只读），仅校验落盘不自动启动。',
      parameters: CONFIGURE_PARAMETERS,
      async run(args, { dataDir } = {}) {
        requireDataDir(dataDir);
        const gate = checkDevServerAgentToolsEnabled(dataDir);
        if (!gate.allowed) return toRunResult(gate.response);

        const action = args.action || 'upsert';
        if (action === 'delete' && !(args.name?.trim() || args.config?.name?.trim())) {
          return invalidParams('删除开发服务器配置时必须提供服务名称 name。');
        }
        if (action === 'upsert' && !args.config) {
          return invalidParams('新增或更新开发服务器配置时必须提供 config 对象。');
        }

        // 可能仍连着旧版 Sidecar，先在本端拒绝敏感写入，不用脱敏副本替换实际参数。
        try {
          assertSafeServerInput(args);
        } catch (err) {
          return sidecarErrorResult({ code: err.code, error: err.message });
        }
        const res = await client.request('/servers/configure', {
          method: 'POST',
          body: {
            workspaceRoot: args.workspaceRoot,
            action,
            ...(args.target !== undefined ? { target: args.target } : {}),
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.config !== undefined ? { config: args.config } : {})
          }
        });

        if (!res?.ok || res?.data?.ok === false) {
          return sidecarErrorResult(res, '保存开发服务器配置失败');
        }

        const data = res.data && typeof res.data === 'object' ? res.data : {};
        const source = data.source || args.target || 'launch.json';
        const targetPath = data.targetPath || '';
        const config = data.config ?? args.config ?? null;
        const servers = Array.isArray(data.servers)
          ? data.servers
          : (Array.isArray(data.configs) ? data.configs : []);
        const saved = data.saved !== undefined
          ? Boolean(data.saved)
          : (action === 'delete' ? Boolean(data.deleted ?? true) : true);
        const serviceName = config?.name || args.name || '';
        const summary = action === 'delete'
          ? (data.deleted === false
            ? (data.readOnly
              ? `开发服务器配置「${serviceName}」来自外部来源 .claude/launch.json（只读），天工不改写该文件。`
              : `未在 ${source} 中找到开发服务器配置「${serviceName}」。`)
            : `已从 ${source} 删除开发服务器配置「${serviceName}」。`)
          : `已将开发服务器「${serviceName}」配置保存至 ${source}${targetPath ? `（${targetPath}）` : ''}。`;

        return successResult(summary, {
          ...data,
          saved,
          targetPath,
          source,
          config,
          servers
        });
      }
    }),
    Object.freeze({
      name: 'dev_server_start',
      title: '启动开发服务器',
      description: '按已配置的服务名称或服务组名称启动/重启本地开发服务器，并与概览面板同步运行态与实时日志；支持通过可选 env 传入本次启动的临时环境变量覆盖（不改写持久化配置；服务已在运行时需配合 restart: true 生效）。',
      parameters: START_PARAMETERS,
      async run(args, { dataDir } = {}) {
        requireDataDir(dataDir);
        const gate = checkDevServerAgentToolsEnabled(dataDir);
        if (!gate.allowed) return toRunResult(gate.response);

        const trimmedName = typeof args.name === 'string' ? args.name.trim() : '';
        const trimmedGroup = typeof args.group === 'string' ? args.group.trim() : '';
        if (!trimmedName && !trimmedGroup) {
          return invalidParams('请提供要启动的服务名称 name 或服务组名称 group。');
        }
        if (trimmedName && trimmedGroup) {
          return invalidParams('参数 name 与 group 互斥，请仅提供其中一项。');
        }

        // 服务组固定等待全部就绪；单服务默认等待，可用 waitForReady: false 关闭。
        // 传输层等待预算（HTTP 超时或 supervisor 调用预算）由宿主执行器按 timeoutSec 自行决定。
        const waitForReady = trimmedGroup ? true : args.waitForReady !== false;

        const res = await client.request('/servers/start', {
          method: 'POST',
          body: {
            workspaceRoot: args.workspaceRoot,
            ...(trimmedGroup ? { group: trimmedGroup } : { name: trimmedName }),
            restart: Boolean(args.restart),
            waitForReady,
            ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
            ...(args.env && typeof args.env === 'object' && !Array.isArray(args.env) ? { env: args.env } : {})
          }
        });

        if (trimmedGroup) {
          const data = res?.data && typeof res.data === 'object' ? res.data : {};
          const hasGroupPayload = Boolean(data.failed || Array.isArray(data.started));
          if (!res?.ok && !hasGroupPayload) {
            return sidecarErrorResult(res, `启动服务组「${trimmedGroup}」失败`);
          }

          const groupName = sanitizeTerminalText(data.group || trimmedGroup, { singleLine: true }) || trimmedGroup;
          const order = Array.isArray(data.order) ? data.order : [];
          const started = Array.isArray(data.started) ? data.started : [];
          const failed = data.failed && typeof data.failed === 'object' ? data.failed : null;
          const remaining = Array.isArray(data.remaining) ? data.remaining : [];
          const servers = Array.isArray(data.servers) ? data.servers : [];

          if (data.ok === false || failed) {
            const failedName = sanitizeTerminalText(failed?.name || 'unknown', { singleLine: true });
            const failedCode = sanitizeTerminalText(failed?.code || 'START_FAILED', { singleLine: true });
            const failedErr = limitedServerText(failed?.error || '启动失败', 240);
            const startedText = started.length > 0
              ? started.map((s) => sanitizeTerminalText(s, { singleLine: true })).join('、')
              : '无';
            const remainingText = remaining.length > 0
              ? remaining.map((s) => sanitizeTerminalText(s, { singleLine: true })).join('、')
              : '无';
            const text = neutralizeUntrustedFenceTags(
              [
                `服务组「${groupName}」启动中止：服务「${failedName}」失败（${failedCode}：${failedErr}）`,
                `已启动（${started.length}）：${startedText}`,
                `未启动（${remaining.length}）：${remainingText}`
              ].join('\n')
            );
            return failureResult(text, {
              ...data,
              ok: false,
              group: data.group || trimmedGroup,
              order,
              started,
              failed,
              remaining,
              servers
            });
          }

          const startedSeq = started.length > 0
            ? started.map((s) => sanitizeTerminalText(s, { singleLine: true })).join(' -> ')
            : '无';
          const summary = neutralizeUntrustedFenceTags(
            `服务组「${groupName}」已全部就绪（启动顺序：${startedSeq}）。`
          );
          return successResult(summary, {
            ...data,
            ok: true,
            group: data.group || trimmedGroup,
            order,
            started,
            failed: null,
            remaining,
            servers
          });
        }

        if (!res?.ok || res?.data?.ok === false) {
          return sidecarErrorResult(res, `启动开发服务器「${trimmedName}」失败`);
        }

        const data = res.data && typeof res.data === 'object' ? res.data : {};
        const serverSnapshot = data.server && typeof data.server === 'object' ? data.server : {};
        const ready = Boolean(data.ready);
        const url = data.url || serverSnapshot.url || '';
        const recentLogs = Array.isArray(data.recentLogs) ? data.recentLogs : [];
        const structured = {
          ...data,
          server: serverSnapshot,
          ready,
          url,
          recentLogs
        };

        if (serverSnapshot.status === 'crashed') {
          const errText = limitedServerText(serverSnapshot.error || '请调用 dev_server_logs 查看错误输出', 240);
          const safeName = sanitizeTerminalText(trimmedName, { singleLine: true }) || 'unknown';
          const headerLine = neutralizeUntrustedFenceTags(
            `开发服务器「${safeName}」启动后异常退出：${errText}`
          );
          let text = headerLine;
          if (recentLogs.length > 0) {
            const alertCandidates = recentLogs.filter((l) => classifyDevServerLogAlert(l).isAlert);
            const excerpt = (alertCandidates.length > 0 ? alertCandidates : recentLogs).slice(-5);
            const excerptLines = [
              `[最近异常日志 · ${excerpt.length} 条]`,
              ...excerpt.map((line) => formatSingleLogLine(line, 240))
            ];
            text = `${headerLine}\n${wrapUntrustedContent(excerptLines.join('\n'), { source: `dev-server:${safeName}` })}`;
          }
          return failureResult(text, structured);
        }

        const summary = serverSnapshot.status === 'starting'
          ? `开发服务器「${trimmedName}」正在启动中（PID：${serverSnapshot.pid ?? '待分配'}）。`
          : `开发服务器「${trimmedName}」已${args.restart ? '重启并' : ''}就绪（状态：${serverSnapshot.status || 'running'}${url ? `，地址：${url}` : (serverSnapshot.pid ? `，PID：${serverSnapshot.pid}` : '')}）。`;

        return successResult(summary, structured);
      }
    }),
    Object.freeze({
      name: 'dev_server_stop',
      title: '停止开发服务器',
      description: '停止指定工作区中单个、服务组或全部运行中的本地开发服务器并清理派生进程树。',
      parameters: STOP_PARAMETERS,
      async run(args, { dataDir } = {}) {
        requireDataDir(dataDir);
        const gate = checkDevServerAgentToolsEnabled(dataDir);
        if (!gate.allowed) return toRunResult(gate.response);

        const trimmedName = typeof args.name === 'string' ? args.name.trim() : '';
        const trimmedGroup = typeof args.group === 'string' ? args.group.trim() : '';
        const stopModeCount = Number(Boolean(args.all)) + Number(Boolean(trimmedName)) + Number(Boolean(trimmedGroup));
        if (stopModeCount === 0) {
          return invalidParams('请提供要停止的服务名称 name、服务组名称 group，或设置 all: true 停止工作区全部服务。');
        }
        if (stopModeCount > 1) {
          return invalidParams('参数 name、group 与 all 互斥，请仅指定一种停止方式。');
        }

        const res = await client.request('/servers/stop', {
          method: 'POST',
          body: {
            workspaceRoot: args.workspaceRoot,
            ...(trimmedName ? { name: trimmedName } : {}),
            ...(trimmedGroup ? { group: trimmedGroup } : {}),
            all: Boolean(args.all)
          }
        });

        if (!res?.ok || res?.data?.ok === false) {
          return sidecarErrorResult(res, '停止开发服务器失败');
        }

        const data = res.data && typeof res.data === 'object' ? res.data : {};
        let stopped = [];
        if (Array.isArray(data.stopped)) {
          stopped = data.stopped;
        } else if (data.stopped === true && (data.server?.name || trimmedName)) {
          stopped = [data.server?.name || trimmedName];
        }
        const servers = Array.isArray(data.servers)
          ? data.servers
          : (data.server ? [data.server] : []);
        let summary;
        if (trimmedGroup) {
          const safeGroup = sanitizeTerminalText(trimmedGroup, { singleLine: true });
          summary = stopped.length > 0
            ? `已停止服务组「${safeGroup}」中的开发服务器：${stopped.join('、')}。`
            : `服务组「${safeGroup}」中暂无运行中的开发服务器。`;
        } else {
          summary = stopped.length > 0
            ? `已停止开发服务器：${stopped.join('、')}。`
            : '目标开发服务器当前未在运行。';
        }

        return successResult(summary, {
          ...data,
          stopped,
          servers
        });
      }
    }),
    Object.freeze({
      name: 'dev_server_logs',
      title: '读取开发服务器日志',
      description: '查询指定开发服务器的控制台日志，支持尾部条数限制、增量序号拉取、输出流筛选与关键字过滤。',
      parameters: LOGS_PARAMETERS,
      async run(args, { dataDir } = {}) {
        requireDataDir(dataDir);
        const gate = checkDevServerAgentToolsEnabled(dataDir);
        if (!gate.allowed) return toRunResult(gate.response);

        const res = await client.request('/servers/logs', {
          method: 'POST',
          body: {
            workspaceRoot: args.workspaceRoot,
            name: args.name,
            tail: args.tail ?? 80,
            ...(args.sinceSeq !== undefined ? { sinceSeq: args.sinceSeq } : {}),
            ...(args.stream !== undefined ? { stream: args.stream } : {}),
            ...(args.grep !== undefined ? { grep: args.grep } : {})
          }
        });

        if (!res?.ok || res?.data?.ok === false) {
          return sidecarErrorResult(res, `读取开发服务器「${args.name}」日志失败`);
        }

        const data = res.data && typeof res.data === 'object' ? res.data : {};
        const lines = Array.isArray(data.lines) ? data.lines : [];
        const basePayload = {
          ...data,
          name: data.name || args.name,
          status: data.status || 'stopped',
          actualPort: data.actualPort ?? null,
          url: data.url || '',
          nextSeq: Number.isInteger(data.nextSeq) ? data.nextSeq : 1,
          totalBuffered: Number.isInteger(data.totalBuffered) ? data.totalBuffered : lines.length,
          lines
        };
        const formatted = formatDevServerLogsResult(basePayload);
        const payload = {
          ...basePayload,
          alertCount: formatted.alertCount,
          omittedCount: formatted.omittedCount,
          budgetApplied: formatted.budgetApplied
        };

        return successResult(formatted.text, payload);
      }
    })
  ]);
}
