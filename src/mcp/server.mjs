/**
 * 天工（TianGong）MCP 服务端
 * - 暴露 5 个模型可见开发服务器协同工具：`dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`
 * - 设置与拦截日志主面板已迁移至 Sidecar 左侧栏原生注入，彻底脱离公网沙箱
 * - 进程启动后挂载 .unref() 后台静默自动更新轮询器（仅在配置启用且全部会话空闲时自动热更）
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { getPluginDataDir, loadSettings } from '../core/settings.mjs';
import {
  readInstalledVersion,
  startBackgroundUpdater
} from '../core/updater.mjs';
import {
  MCP_FALLBACK_MIN_INTERVAL_MS,
  MCP_FALLBACK_POLL_INTERVAL_MS,
  startQuotaSampler
} from '../core/quota-sampler.mjs';
import { hydrateRuntimePricing } from '../core/pricing-store.mjs';
import { requestSidecar } from '../core/sidecar-client.mjs';
import {
  classifyDevServerLogAlert,
  estimateTokens,
  normalizePositiveInt,
  sanitizeTerminalText
} from '../core/cli-contract.mjs';
import {
  neutralizeUntrustedFenceTags,
  wrapUntrustedContent
} from '../core/untrusted-fence.mjs';

export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.22.2';
const AGENT_TOOLS_DISABLED_MESSAGE = '天工服务器管理 Agent 协同工具当前未开启，请在左侧栏天工面板中启用。';
const DEFAULT_LOG_BODY_MAX_CHARS = 6000;
const DEFAULT_LOG_LINE_MAX_CHARS = 320;
const DEFAULT_LOG_MAX_PINNED_ALERTS = 12;
const DEFAULT_LIST_MAX_DETECTED = 10;
const DEFAULT_LIST_MAX_OTHER_RUNNING = 8;

function parseCliArg(flag, argv = process.argv) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  const prefix = `${flag}=`;
  const eqArg = argv.find((a) => a.startsWith(prefix));
  if (eqArg) return eqArg.slice(prefix.length);
  return undefined;
}

function resolveDefaultPluginRoot() {
  const cliRoot = parseCliArg('--plugin-root');
  if (cliRoot) return resolve(cliRoot);
  if (process.env.PLUGIN_ROOT) return resolve(process.env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..'),
    resolve(here, '../..')
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'plugin.json'))) return dir;
  }
  return candidates[0];
}

function checkDevServerAgentToolsEnabled(dataDir) {
  const settings = loadSettings({ dataDir });
  const devServers = settings?.modules?.devServers;
  if (!settings?.enabled || !devServers?.enabled || !devServers?.agentToolsEnabled) {
    return {
      allowed: false,
      settings,
      response: {
        isError: true,
        content: [{ type: 'text', text: AGENT_TOOLS_DISABLED_MESSAGE }],
        structuredContent: { code: 'AGENT_TOOLS_DISABLED' }
      }
    };
  }
  return { allowed: true, settings, response: null };
}

function buildSidecarErrorResult(res, fallbackMessage = 'Sidecar 请求失败', extraStructured = {}) {
  const code = res?.code || res?.data?.code || 'SIDECAR_ERROR';
  const error = res?.error || res?.data?.error || fallbackMessage;
  return {
    isError: true,
    content: [{ type: 'text', text: error }],
    structuredContent: {
      ...extraStructured,
      code,
      error
    }
  };
}


function formatSingleLogLine(line, maxLineChars = DEFAULT_LOG_LINE_MAX_CHARS) {
  const seq = line?.seq ?? '?';
  const stream = sanitizeTerminalText(line?.stream || 'stdout', { singleLine: true }) || 'stdout';
  const text = sanitizeTerminalText(line?.text ?? '', { singleLine: true, maxChars: maxLineChars });
  return `#${seq} [${stream}] ${text}`;
}

/**
 * 格式化 dev_server_list 紧凑摘要：异常/崩溃服务永远置顶免截断，其余按预算紧凑排列
 */
export function formatDevServerListSummary(payload, opts = {}) {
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
      const errMsg = sanitizeTerminalText(s?.error || '进程异常退出，请调用 dev_server_logs 查看错误输出', {
        singleLine: true,
        maxChars: 200
      });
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

/**
 * 构建天工 MCP Server 实例（导出供单元测试与 CLI 复用）
 */
export function createTianGongMcpServer(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir || parseCliArg('--data-dir'));
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const sidecarRequestFn = options.sidecarRequestFn || requestSidecar;
  const version = readInstalledVersion(pluginRoot, FALLBACK_VERSION);

  const server = new McpServer({
    name: 'tiangong',
    version
  });

  // 以下 5 个 dev_server_* 工具对模型可见，受 settings.modules.devServers.agentToolsEnabled 实时门控
  server.registerTool(
    'dev_server_list',
    {
      title: '列出开发服务器',
      description: '列出指定工作区已配置的本地开发服务器、运行状态、可选自动探测候选及其他工作区运行中服务。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        includeDetected: z.boolean().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const res = await sidecarRequestFn('/servers/list', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          includeDetected: Boolean(args.includeDetected)
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        if (res?.code === 'SIDECAR_UNAVAILABLE') {
          const message = res.error || '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。';
          return {
            content: [{ type: 'text', text: message }],
            structuredContent: {
              workspaceRoot: args.workspaceRoot,
              sidecarReady: false,
              servers: [],
              detected: [],
              otherRunning: [],
              groups: {},
              code: 'SIDECAR_UNAVAILABLE',
              error: message
            }
          };
        }
        return buildSidecarErrorResult(res, '查询工作区开发服务器失败');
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
      return {
        content: [{ type: 'text', text: formatDevServerListSummary(payload) }],
        structuredContent: payload
      };
    }
  );

  server.registerTool(
    'dev_server_configure',
    {
      title: '配置开发服务器',
      description: '新增、更新或删除指定工作区的本地开发服务器配置（.claude/launch.json 或本机私密配置），仅校验落盘不自动启动。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        action: z.enum(['upsert', 'delete']).optional(),
        target: z.enum(['launch.json', 'private']).optional(),
        name: z.string().optional(),
        config: z.object({
          name: z.string().min(1),
          runtimeExecutable: z.string().optional(),
          runtimeArgs: z.array(z.string()).optional(),
          cwd: z.string().optional(),
          port: z.number().int().min(1).max(65535).nullable().optional(),
          autoPort: z.boolean().optional(),
          env: z.record(z.string()).optional(),
          url: z.string().optional(),
          autoVerify: z.boolean().optional(),
          dependsOn: z.array(z.string().min(1)).max(16).optional(),
          readyCheck: z.object({
            type: z.enum(['http', 'logRegex']),
            path: z.string().min(1).max(256).optional(),
            expectStatus: z.array(z.number().int().min(100).max(599)).length(2).optional(),
            pattern: z.string().min(1).max(256).optional(),
            timeoutSec: z.number().int().min(1).max(120).optional()
          }).optional(),
          autoRestart: z.object({
            enabled: z.boolean(),
            maxRetries: z.number().int().min(0).max(10).optional(),
            backoffMs: z.number().int().min(100).max(60000).optional(),
            maxBackoffMs: z.number().int().min(500).max(300000).optional()
          }).optional()
        }).optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const action = args.action || 'upsert';
      if (action === 'delete' && !(args.name?.trim() || args.config?.name?.trim())) {
        return {
          isError: true,
          content: [{ type: 'text', text: '删除开发服务器配置时必须提供服务名称 name。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }
      if (action === 'upsert' && !args.config) {
        return {
          isError: true,
          content: [{ type: 'text', text: '新增或更新开发服务器配置时必须提供 config 对象。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      const res = await sidecarRequestFn('/servers/configure', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          action,
          ...(args.target !== undefined ? { target: args.target } : {}),
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.config !== undefined ? { config: args.config } : {})
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, '保存开发服务器配置失败');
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
          ? `未在 ${source} 中找到开发服务器配置「${serviceName}」。`
          : `已从 ${source} 删除开发服务器配置「${serviceName}」。`)
        : `已将开发服务器「${serviceName}」配置保存至 ${source}${targetPath ? `（${targetPath}）` : ''}。`;

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...data,
          saved,
          targetPath,
          source,
          config,
          servers
        }
      };
    }
  );

  server.registerTool(
    'dev_server_start',
    {
      title: '启动开发服务器',
      description: '按已配置的服务名称或服务组名称启动/重启本地开发服务器，并与概览面板同步运行态与实时日志；支持通过可选 env 传入本次启动的临时环境变量覆盖（不改写持久化配置；服务已在运行时需配合 restart: true 生效）。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().min(1).optional(),
        group: z.string().min(1).optional(),
        restart: z.boolean().optional(),
        waitForReady: z.boolean().optional(),
        timeoutSec: z.number().int().min(5).max(120).optional(),
        env: z.record(z.string(), z.string()).optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const trimmedName = typeof args.name === 'string' ? args.name.trim() : '';
      const trimmedGroup = typeof args.group === 'string' ? args.group.trim() : '';
      if (!trimmedName && !trimmedGroup) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请提供要启动的服务名称 name 或服务组名称 group。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }
      if (trimmedName && trimmedGroup) {
        return {
          isError: true,
          content: [{ type: 'text', text: '参数 name 与 group 互斥，请仅提供其中一项。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      const waitForReady = trimmedGroup ? true : args.waitForReady !== false;
      const configuredReadySec = Number(gate.settings?.modules?.devServers?.readyTimeoutSec) || 30;
      const effectiveTimeoutSec = args.timeoutSec || configuredReadySec || 30;
      const timeoutMs = trimmedGroup
        ? Math.min(300, effectiveTimeoutSec * 3 + 15) * 1000
        : (effectiveTimeoutSec + 10) * 1000;

      const res = await sidecarRequestFn('/servers/start', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          ...(trimmedGroup ? { group: trimmedGroup } : { name: trimmedName }),
          restart: Boolean(args.restart),
          waitForReady,
          ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
          ...(args.env && typeof args.env === 'object' && !Array.isArray(args.env) ? { env: args.env } : {})
        },
        dataDir,
        timeoutMs
      });

      if (trimmedGroup) {
        const data = res?.data && typeof res.data === 'object' ? res.data : {};
        const hasGroupPayload = Boolean(data.failed || Array.isArray(data.started));
        if (!res?.ok && !hasGroupPayload) {
          return buildSidecarErrorResult(res, `启动服务组「${trimmedGroup}」失败`);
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
          const failedErr = sanitizeTerminalText(failed?.error || '启动失败', { singleLine: true, maxChars: 240 });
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
          return {
            isError: true,
            content: [{ type: 'text', text }],
            structuredContent: {
              ...data,
              ok: false,
              group: data.group || trimmedGroup,
              order,
              started,
              failed,
              remaining,
              servers
            }
          };
        }

        const startedSeq = started.length > 0
          ? started.map((s) => sanitizeTerminalText(s, { singleLine: true })).join(' -> ')
          : '无';
        const summary = neutralizeUntrustedFenceTags(
          `服务组「${groupName}」已全部就绪（启动顺序：${startedSeq}）。`
        );
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            ...data,
            ok: true,
            group: data.group || trimmedGroup,
            order,
            started,
            failed: null,
            remaining,
            servers
          }
        };
      }

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, `启动开发服务器「${trimmedName}」失败`);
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
        const errText = sanitizeTerminalText(
          serverSnapshot.error || '请调用 dev_server_logs 查看错误输出',
          { singleLine: true, maxChars: 240 }
        );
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
        return {
          isError: true,
          content: [{
            type: 'text',
            text
          }],
          structuredContent: structured
        };
      }

      const summary = serverSnapshot.status === 'starting'
        ? `开发服务器「${trimmedName}」正在启动中（PID：${serverSnapshot.pid ?? '待分配'}）。`
        : `开发服务器「${trimmedName}」已${args.restart ? '重启并' : ''}就绪（状态：${serverSnapshot.status || 'running'}${url ? `，地址：${url}` : (serverSnapshot.pid ? `，PID：${serverSnapshot.pid}` : '')}）。`;

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: structured
      };
    }
  );

  server.registerTool(
    'dev_server_stop',
    {
      title: '停止开发服务器',
      description: '停止指定工作区中单个、服务组或全部运行中的本地开发服务器并清理派生进程树。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().optional(),
        group: z.string().min(1).optional(),
        all: z.boolean().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const trimmedName = typeof args.name === 'string' ? args.name.trim() : '';
      const trimmedGroup = typeof args.group === 'string' ? args.group.trim() : '';
      const stopModeCount = Number(Boolean(args.all)) + Number(Boolean(trimmedName)) + Number(Boolean(trimmedGroup));
      if (stopModeCount === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请提供要停止的服务名称 name、服务组名称 group，或设置 all: true 停止工作区全部服务。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }
      if (stopModeCount > 1) {
        return {
          isError: true,
          content: [{ type: 'text', text: '参数 name、group 与 all 互斥，请仅指定一种停止方式。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      const res = await sidecarRequestFn('/servers/stop', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedGroup ? { group: trimmedGroup } : {}),
          all: Boolean(args.all)
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, '停止开发服务器失败');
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

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          ...data,
          stopped,
          servers
        }
      };
    }
  );

  server.registerTool(
    'dev_server_logs',
    {
      title: '读取开发服务器日志',
      description: '查询指定开发服务器的控制台日志，支持尾部条数限制、增量序号拉取、输出流筛选与关键字过滤。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().min(1),
        tail: z.number().int().min(1).max(500).optional(),
        sinceSeq: z.number().int().min(0).optional(),
        stream: z.enum(['all', 'stdout', 'stderr']).optional(),
        grep: z.string().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const res = await sidecarRequestFn('/servers/logs', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          name: args.name,
          tail: args.tail ?? 80,
          ...(args.sinceSeq !== undefined ? { sinceSeq: args.sinceSeq } : {}),
          ...(args.stream !== undefined ? { stream: args.stream } : {}),
          ...(args.grep !== undefined ? { grep: args.grep } : {})
        },
        dataDir
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, `读取开发服务器「${args.name}」日志失败`);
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

      return {
        content: [{ type: 'text', text: formatted.text }],
        structuredContent: payload
      };
    }
  );

  return server;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  const dataDir = getPluginDataDir(parseCliArg('--data-dir'));
  const pluginRoot = resolveDefaultPluginRoot();
  const server = createTianGongMcpServer({ dataDir, pluginRoot });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (process.env.TIANGONG_DISABLE_BG_UPDATER !== '1') {
    startBackgroundUpdater({ dataDir, pluginRoot });
  }
  if (process.env.TIANGONG_DISABLE_QUOTA_SAMPLER !== '1') {
    hydrateRuntimePricing({ dataDir });
    startQuotaSampler({
      dataDir,
      enableUsageObservation: true,
      resolveAccountEmail: true,
      getSettings: () => loadSettings({ dataDir }),
      pollIntervalMs: MCP_FALLBACK_POLL_INTERVAL_MS,
      minIntervalMs: MCP_FALLBACK_MIN_INTERVAL_MS,
      initialDelayMs: 5000
    });
  }
}
