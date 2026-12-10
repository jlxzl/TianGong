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

export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.18.2';
const AGENT_TOOLS_DISABLED_MESSAGE = '天工服务器管理 Agent 协同工具当前未开启，请在左侧栏天工面板中启用。';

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


function formatDevServerListSummary(payload) {
  const { workspaceRoot, servers, detected, otherRunning } = payload;
  const parts = [];
  if (servers.length === 0) {
    parts.push(`工作区 ${workspaceRoot} 暂无已配置开发服务器`);
  } else {
    const runningCount = servers.filter((s) => s.status === 'running' || s.status === 'attached').length;
    const items = servers
      .map((s) => `${s.name}(${s.status}${s.actualPort ? `:${s.actualPort}` : ''})`)
      .join('、');
    parts.push(`工作区 ${workspaceRoot} 共 ${servers.length} 个服务（${runningCount} 个运行中）：${items}`);
  }
  if (detected.length > 0) {
    parts.push(`自动探测到 ${detected.length} 个候选：${detected.map((d) => d.name).join('、')}`);
  }
  if (otherRunning.length > 0) {
    parts.push(`其他工作区运行中 ${otherRunning.length} 个`);
  }
  return `${parts.join('；')}。`;
}

function formatDevServerLogsSummary(payload) {
  const header = `[${payload.name}] 状态：${payload.status}${payload.url ? `（${payload.url}）` : ''}，返回 ${payload.lines.length} 条日志（nextSeq=${payload.nextSeq}，缓冲共 ${payload.totalBuffered} 条）`;
  if (payload.lines.length === 0) {
    return `${header}\n（暂无匹配日志）`;
  }
  const body = payload.lines
    .map((line) => `#${line.seq} [${line.stream || 'stdout'}] ${line.text}`)
    .join('\n');
  return `${header}\n${body}`;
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
              code: 'SIDECAR_UNAVAILABLE',
              error: message
            }
          };
        }
        return buildSidecarErrorResult(res, '查询工作区开发服务器失败');
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const payload = {
        workspaceRoot: data.workspaceRoot || args.workspaceRoot,
        sidecarReady: true,
        servers: Array.isArray(data.servers) ? data.servers : [],
        detected: Array.isArray(data.detected) ? data.detected : [],
        otherRunning: Array.isArray(data.otherRunning) ? data.otherRunning : []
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
          autoVerify: z.boolean().optional()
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
      description: '按已配置的服务名称启动或重启本地开发服务器，并与概览面板同步运行态与实时日志；支持通过可选 env 传入本次启动的临时环境变量覆盖（不改写持久化配置；服务已在运行时需配合 restart: true 生效）。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().min(1),
        restart: z.boolean().optional(),
        waitForReady: z.boolean().optional(),
        timeoutSec: z.number().int().min(5).max(120).optional(),
        env: z.record(z.string(), z.string()).optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      const waitForReady = args.waitForReady !== false;
      const configuredReadySec = Number(gate.settings?.modules?.devServers?.readyTimeoutSec) || 30;
      const effectiveTimeoutSec = args.timeoutSec || configuredReadySec || 30;
      const timeoutMs = (effectiveTimeoutSec + 10) * 1000;

      const res = await sidecarRequestFn('/servers/start', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          name: args.name,
          restart: Boolean(args.restart),
          waitForReady,
          ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
          ...(args.env && typeof args.env === 'object' && !Array.isArray(args.env) ? { env: args.env } : {})
        },
        dataDir,
        timeoutMs
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, `启动开发服务器「${args.name}」失败`);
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
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `开发服务器「${args.name}」启动后异常退出：${serverSnapshot.error || '请调用 dev_server_logs 查看错误输出'}`
          }],
          structuredContent: structured
        };
      }

      const summary = serverSnapshot.status === 'starting'
        ? `开发服务器「${args.name}」正在启动中（PID：${serverSnapshot.pid ?? '待分配'}）。`
        : `开发服务器「${args.name}」已${args.restart ? '重启并' : ''}就绪（状态：${serverSnapshot.status || 'running'}${url ? `，地址：${url}` : (serverSnapshot.pid ? `，PID：${serverSnapshot.pid}` : '')}）。`;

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
      description: '停止指定工作区中单个或全部运行中的本地开发服务器并清理派生进程树。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().optional(),
        all: z.boolean().optional()
      }
    },
    async (args) => {
      const gate = checkDevServerAgentToolsEnabled(dataDir);
      if (!gate.allowed) return gate.response;

      if (!args.all && !args.name?.trim()) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请提供要停止的服务名称 name，或设置 all: true 停止工作区全部服务。' }],
          structuredContent: { code: 'INVALID_PARAMS' }
        };
      }

      const res = await sidecarRequestFn('/servers/stop', {
        method: 'POST',
        body: {
          workspaceRoot: args.workspaceRoot,
          ...(args.name !== undefined ? { name: args.name } : {}),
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
      } else if (data.stopped === true && (data.server?.name || args.name)) {
        stopped = [data.server?.name || args.name];
      }
      const servers = Array.isArray(data.servers)
        ? data.servers
        : (data.server ? [data.server] : []);
      const summary = stopped.length > 0
        ? `已停止开发服务器：${stopped.join('、')}。`
        : '目标开发服务器当前未在运行。';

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
      const payload = {
        ...data,
        name: data.name || args.name,
        status: data.status || 'stopped',
        actualPort: data.actualPort ?? null,
        url: data.url || '',
        nextSeq: Number.isInteger(data.nextSeq) ? data.nextSeq : 1,
        totalBuffered: Number.isInteger(data.totalBuffered) ? data.totalBuffered : lines.length,
        lines
      };

      return {
        content: [{ type: 'text', text: formatDevServerLogsSummary(payload) }],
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
