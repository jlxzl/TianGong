/**
 * 天工（TianGong）MCP App 服务端
 * - 暴露 6 个模型可见工具：`open_tiangong`（声明 global + aux_pane 双入口）与 5 个 `dev_server_*` 服务器协同工具
 * - 其余 10 个配置/配额/日志/更新/面板运维工具全部配置 visibility: ["app"]，对模型完全不可见
 * - UI 资源 ui://tiangong/app.html 采用严格默认 CSP（单文件自包含 HTML，零外部域名依赖）
 * - 进程启动后挂载 .unref() 后台静默自动更新轮询器（仅在配置启用且全部会话空闲时自动热更）
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import {
  EFFORT_LABELS,
  MODEL_CATALOG,
  RESEARCH_SUBAGENT_MODELS
} from '../core/models.mjs';
import {
  getPluginDataDir,
  loadSettings,
  resetSettings,
  saveSettings
} from '../core/settings.mjs';
import { clearEvents, readEvents } from '../core/events.mjs';
import { readRoutingStats, resetRoutingStats } from '../core/routing-stats.mjs';
import { readQuotaSamples } from '../core/antigravity-db.mjs';
import {
  readInstalledVersion,
  readUpdateState,
  runUpdateCheck,
  runUpdateInstall,
  startBackgroundUpdater
} from '../core/updater.mjs';
import { requestSidecar } from '../core/sidecar-client.mjs';
import { manualLaunchCommand } from '../sidecar/cdp-launcher.mjs';

export const APP_URI = 'ui://tiangong/app.html';
export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.4.1';
const VALID_OPEN_TABS = new Set(['quota-guard', 'dev-servers', 'events']);
const AGENT_TOOLS_DISABLED_MESSAGE = '天工服务器管理 Agent 协同工具当前未开启，请在天工设置面板中启用。';

// [TEMP-PERF-DIAG] 临时首开白屏耗时诊断日志，定位完成后删除
function appendPerfDiag(dataDir, eventName, payload = {}) {
  try {
    const dir = getPluginDataDir(dataDir);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const record = {
      ts: now,
      iso: new Date(now).toISOString(),
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      event: eventName,
      ...payload
    };
    appendFileSync(join(dir, 'perf-diag.jsonl'), JSON.stringify(record) + '\n', 'utf8');
  } catch {
    // 诊断日志异常静默忽略
  }
}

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

function resolveDefaultHtmlPath(pluginRoot) {
  if (process.env.TIANGONG_APP_HTML && existsSync(process.env.TIANGONG_APP_HTML)) {
    return process.env.TIANGONG_APP_HTML;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'app.html'),
    join(pluginRoot, 'dist', 'app.html'),
    resolve(here, '../../dist/app.html')
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

function buildStatePayload({ dataDir, pluginRoot, appDataDir, quotaSamplesPath, now = Date.now() }) {
  const settings = loadSettings({ dataDir });
  const version = readInstalledVersion(pluginRoot, FALLBACK_VERSION);
  const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
  const quota = readQuotaSamples({
    quotaSamplesPath,
    appDataDir,
    freshnessMinutes: freshness,
    now
  });
  const events = readEvents({ dataDir, limit: 200 });
  const routingStats = readRoutingStats({ dataDir });
  const totalSavedUsd = Number(
    events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
  );
  const repoSlug = settings.autoUpdate?.repository || 'jlxzl/TianGong';
  const updateState = readUpdateState({ dataDir, currentVersion: version, now });

  return {
    version,
    repositoryUrl: `https://github.com/${repoSlug}`,
    dataDir: getPluginDataDir(dataDir),
    settings,
    quota,
    events,
    totalSavedUsd,
    routingStats,
    updateState,
    catalog: {
      models: MODEL_CATALOG,
      effortLabels: EFFORT_LABELS,
      researchSubagentModels: RESEARCH_SUBAGENT_MODELS
    }
  };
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

function invalidParamsError(message, extraStructured = {}) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      ...extraStructured,
      code: 'INVALID_PARAMS',
      error: message
    }
  };
}

function resolveDevServerActionRequest(args, dataDir) {
  const action = args.action;
  if (action === 'stopAll') {
    return {
      path: '/servers/stop',
      body: {
        ...(args.workspaceRoot?.trim() ? { workspaceRoot: args.workspaceRoot } : {}),
        all: true
      }
    };
  }
  if (action === 'openUrl') {
    if (!args.url?.trim()) {
      return { errorResult: invalidParamsError('打开预览地址必须提供 url。', { ok: false }) };
    }
    return { path: '/servers/open-url', body: { url: args.url } };
  }
  if (!args.workspaceRoot?.trim() || !args.name?.trim()) {
    return { errorResult: invalidParamsError(`执行 ${action} 操作必须提供 workspaceRoot 与 name。`, { ok: false }) };
  }
  if (action === 'start' || action === 'restart') {
    const settings = loadSettings({ dataDir });
    const readyTimeoutSec = Number(settings?.modules?.devServers?.readyTimeoutSec) || 30;
    return {
      path: '/servers/start',
      timeoutMs: (readyTimeoutSec + 10) * 1000,
      body: {
        workspaceRoot: args.workspaceRoot,
        name: args.name,
        restart: action === 'restart',
        waitForReady: true
      }
    };
  }
  if (action === 'stop') {
    return {
      path: '/servers/stop',
      body: { workspaceRoot: args.workspaceRoot, name: args.name, all: false }
    };
  }
  return {
    path: '/servers/logs',
    body: {
      workspaceRoot: args.workspaceRoot,
      name: args.name,
      tail: args.tail ?? 200,
      ...(args.sinceSeq !== undefined ? { sinceSeq: args.sinceSeq } : {}),
      ...(args.stream !== undefined ? { stream: args.stream } : {}),
      ...(args.grep !== undefined ? { grep: args.grep } : {})
    }
  };
}

function notifySidecarSettingsReload(sidecarRequestFn, dataDir) {
  void Promise.resolve(
    sidecarRequestFn('/settings/reload', { method: 'POST', body: {}, dataDir })
  ).catch(() => {});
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
 * 构建天工 MCP App Server 实例（导出供单元测试与 CLI 复用）
 */
export function createTianGongMcpServer(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir || parseCliArg('--data-dir'));
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const appDataDir = options.appDataDir;
  const quotaSamplesPath = options.quotaSamplesPath;
  const htmlPath = options.htmlPath || resolveDefaultHtmlPath(pluginRoot);
  const fetcher = options.fetcher || globalThis.fetch;
  const restartFn = options.restartFn;
  const sidecarRequestFn = options.sidecarRequestFn || requestSidecar;
  const version = readInstalledVersion(pluginRoot, FALLBACK_VERSION);

  const server = new McpServer({
    name: 'tiangong',
    version
  });

  // 打开天工设置与状态面板（同时挂载 global 主栏与 aux_pane 侧边栏）
  registerAppTool(
    server,
    'open_tiangong',
    {
      title: '天工',
      description: '打开天工（TianGong）设置、服务器管理与额度守卫拦截日志面板。',
      inputSchema: {
        tab: z.enum(['quota-guard', 'dev-servers', 'events']).optional()
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '天工' },
            { type: 'global', title: '天工' }
          ]
        }
      }
    },
    async (args = {}) => {
      const t0 = performance.now();
      const state = buildStatePayload({ dataDir, pluginRoot, appDataDir, quotaSamplesPath });
      const initialTab = VALID_OPEN_TABS.has(args?.tab) ? args.tab : 'quota-guard';
      appendPerfDiag(dataDir, 'open_tiangong', {
        durationMs: Number((performance.now() - t0).toFixed(2)),
        initialTab,
        argKeys: Object.keys(args || {})
      });
      return {
        content: [{ type: 'text', text: '已打开天工设置、服务器管理与额度守卫面板。' }],
        structuredContent: {
          initialTab,
          ...state
        }
      };
    }
  );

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
      description: '按已配置的服务名称启动或重启本地开发服务器，并与概览面板同步运行态与实时日志。',
      inputSchema: {
        workspaceRoot: z.string().min(1),
        name: z.string().min(1),
        restart: z.boolean().optional(),
        waitForReady: z.boolean().optional(),
        timeoutSec: z.number().int().min(5).max(120).optional()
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
          ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {})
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

  // 以下全部工具仅对 MCP App 前端可见（visibility: ["app"]），绝不暴露给模型
  registerAppTool(
    server,
    'tg_get_state',
    {
      title: '读取天工状态',
      description: '读取天工配置、Gemini 实时配额采样、模型目录、拦截日志与更新状态。',
      inputSchema: {
        diag: z.record(z.unknown()).optional()
      },
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async (args = {}) => {
      if (args?.diag && typeof args.diag === 'object') {
        appendPerfDiag(dataDir, 'ui_diag', { diag: args.diag });
        if (args.diag.beaconOnly === true) {
          return {
            content: [{ type: 'text', text: 'DIAG_OK' }],
            structuredContent: {}
          };
        }
      }
      const t0 = performance.now();
      const state = buildStatePayload({ dataDir, pluginRoot, appDataDir, quotaSamplesPath });
      appendPerfDiag(dataDir, 'tg_get_state', {
        durationMs: Number((performance.now() - t0).toFixed(2))
      });
      return {
        content: [{ type: 'text', text: 'OK' }],
        structuredContent: state
      };
    }
  );

  registerAppTool(
    server,
    'tg_save_settings',
    {
      title: '保存天工配置',
      description: '合并校验并原子保存天工配置至 ${PLUGIN_DATA}/settings.json。',
      inputSchema: {
        patch: z.record(z.unknown())
      },
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async (args) => {
      const saved = saveSettings(args?.patch || {}, { dataDir });
      notifySidecarSettingsReload(sidecarRequestFn, dataDir);
      const state = buildStatePayload({ dataDir, pluginRoot, appDataDir, quotaSamplesPath });
      return {
        content: [{ type: 'text', text: 'SAVED' }],
        structuredContent: {
          savedAt: Date.now(),
          settings: saved,
          quota: state.quota,
          updateState: state.updateState
        }
      };
    }
  );

  registerAppTool(
    server,
    'tg_reset_settings',
    {
      title: '恢复天工默认配置',
      description: '将天工全部配置恢复为出厂默认值。',
      inputSchema: {},
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async () => {
      const settings = resetSettings({ dataDir });
      notifySidecarSettingsReload(sidecarRequestFn, dataDir);
      const state = buildStatePayload({ dataDir, pluginRoot, appDataDir, quotaSamplesPath });
      return {
        content: [{ type: 'text', text: 'RESET' }],
        structuredContent: {
          savedAt: Date.now(),
          settings,
          quota: state.quota,
          updateState: state.updateState
        }
      };
    }
  );

  registerAppTool(
    server,
    'tg_get_events',
    {
      title: '查询天工拦截日志',
      description: '查询近期额度守卫拦截、改写、冷启动熔断、自动收尾与自动更新记录。',
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional(),
        event: z.string().optional(),
        action: z.string().optional(),
        rule: z.string().optional()
      },
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async (args = {}) => {
      const events = readEvents({
        dataDir,
        limit: args.limit ?? 200,
        event: args.event || '',
        action: args.action || '',
        rule: args.rule || ''
      });
      const routingStats = readRoutingStats({ dataDir });
      const totalSavedUsd = Number(
        events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
      );
      return {
        content: [{ type: 'text', text: `EVENTS:${events.length}` }],
        structuredContent: { events, totalSavedUsd, routingStats }
      };
    }
  );

  registerAppTool(
    server,
    'tg_clear_events',
    {
      title: '清空天工拦截日志',
      description: '清空 ${PLUGIN_DATA}/events.jsonl 中的历史拦截记录（可选同时重置轻量分流统计）。',
      inputSchema: {
        resetRoutingStats: z.boolean().optional()
      },
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async (args = {}) => {
      const clearedEvents = clearEvents({ dataDir });
      let clearedStats = true;
      let routingStats;
      if (args?.resetRoutingStats === true) {
        const resetRes = resetRoutingStats({ dataDir });
        clearedStats = resetRes !== null;
        routingStats = resetRes || readRoutingStats({ dataDir });
      } else {
        routingStats = readRoutingStats({ dataDir });
      }
      const cleared = clearedEvents && clearedStats;
      const events = clearedEvents ? [] : readEvents({ dataDir, limit: 200 });
      const totalSavedUsd = clearedEvents
        ? 0
        : Number(events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2));
      return {
        content: [{ type: 'text', text: cleared ? 'CLEARED' : 'FAILED' }],
        structuredContent: { cleared, events, totalSavedUsd, routingStats }
      };
    }
  );

  registerAppTool(
    server,
    'tg_check_update',
    {
      title: '检查天工更新',
      description: '立即查询 GitHub Releases 检查是否存在天工新版本。',
      inputSchema: {},
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async () => {
      const currentVersion = readInstalledVersion(pluginRoot, FALLBACK_VERSION);
      const { result, state } = await runUpdateCheck({
        dataDir,
        pluginRoot,
        currentVersion,
        fetcher
      });
      return {
        content: [{ type: 'text', text: `UPDATE_CHECK:${state.status}` }],
        structuredContent: { result, updateState: state }
      };
    }
  );

  registerAppTool(
    server,
    'tg_apply_update',
    {
      title: '执行天工热更新',
      description: '下载并校验 GitHub Release SHA256 安装包，原子覆盖插件目录并热刷新 MCP 服务。',
      inputSchema: {},
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async () => {
      const currentVersion = readInstalledVersion(pluginRoot, FALLBACK_VERSION);
      try {
        const outcome = await runUpdateInstall({
          dataDir,
          pluginRoot,
          currentVersion,
          fetcher,
          ...(restartFn ? { restartFn } : {}),
          deferRestartMs: 350
        });
        return {
          content: [{ type: 'text', text: outcome.updated ? `UPDATED:${outcome.toVersion}` : `NO_UPDATE:${outcome.status}` }],
          structuredContent: {
            updated: outcome.updated,
            fromVersion: outcome.fromVersion || currentVersion,
            toVersion: outcome.toVersion || currentVersion,
            filesUpdated: outcome.filesUpdated || 0,
            restarted: Boolean(outcome.restart?.restarted),
            restartScheduled: Boolean(outcome.restart?.scheduled),
            needsManualRefresh: Boolean(outcome.restart?.needsManualRefresh),
            updateState: outcome.state
          }
        };
      } catch (err) {
        const updateState = readUpdateState({ dataDir, currentVersion });
        return {
          content: [{ type: 'text', text: `UPDATE_FAILED:${err?.message || 'unknown'}` }],
          structuredContent: {
            updated: false,
            error: String(err?.message || '更新失败'),
            updateState
          }
        };
      }
    }
  );

  registerAppTool(
    server,
    'tg_dev_servers_status',
    {
      title: '读取 Sidecar 与服务器总览状态',
      description: '并发查询天工 Sidecar 健康度、CDP 挂载状态与跨工作区运行中开发服务器总览。',
      inputSchema: {},
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async () => {
      const [healthRes, allRes] = await Promise.all([
        sidecarRequestFn('/health', { method: 'GET', dataDir }),
        sidecarRequestFn('/servers/all', { method: 'POST', body: {}, dataDir })
      ]);
      const sidecarReady = Boolean(healthRes?.ok);
      const sidecarError = sidecarReady
        ? ''
        : (healthRes?.error || allRes?.error || '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。');
      const health = sidecarReady && healthRes?.data && typeof healthRes.data === 'object'
        ? healthRes.data
        : null;
      const running = allRes?.ok && Array.isArray(allRes.data?.running)
        ? allRes.data.running
        : [];
      const manualCommand = (
        (typeof health?.cdp?.manualCommand === 'string' && health.cdp.manualCommand) ||
        (typeof health?.manualCommand === 'string' && health.manualCommand) ||
        manualLaunchCommand()
      );
      return {
        content: [{ type: 'text', text: sidecarReady ? `SIDECAR_READY:${running.length}` : 'SIDECAR_UNAVAILABLE' }],
        structuredContent: {
          sidecarReady,
          sidecarError,
          health,
          running,
          manualCommand
        }
      };
    }
  );

  registerAppTool(
    server,
    'tg_dev_servers_action',
    {
      title: '控制开发服务器',
      description: '供天工设置面板兜底执行开发服务器启停、重启、日志查询与浏览器预览打开操作。',
      inputSchema: {
        action: z.enum(['start', 'stop', 'restart', 'stopAll', 'logs', 'openUrl']),
        workspaceRoot: z.string().optional(),
        name: z.string().optional(),
        url: z.string().optional(),
        tail: z.number().int().min(1).max(500).optional(),
        sinceSeq: z.number().int().min(0).optional(),
        stream: z.enum(['all', 'stdout', 'stderr']).optional(),
        grep: z.string().optional()
      },
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async (args) => {
      const action = args.action;
      const spec = resolveDevServerActionRequest(args, dataDir);
      if (spec.errorResult) return spec.errorResult;

      const res = await sidecarRequestFn(spec.path, {
        method: 'POST',
        body: spec.body,
        dataDir,
        ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {})
      });

      if (!res?.ok || res?.data?.ok === false) {
        return buildSidecarErrorResult(res, '服务器操作失败', { ok: false });
      }

      const payload = res.data && typeof res.data === 'object' ? res.data : {};
      return {
        content: [{ type: 'text', text: `OK:${action}` }],
        structuredContent: {
          ...payload,
          ok: true,
          action
        }
      };
    }
  );

  registerAppTool(
    server,
    'tg_dev_servers_cdp_action',
    {
      title: '执行 CDP 运维操作',
      description: '供天工设置面板修补或还原 Antigravity 启动快捷方式、触发带调试端口重启或获取手动启动命令。',
      inputSchema: {
        action: z.enum(['patchLaunchers', 'restoreLaunchers', 'relaunchWithCdp', 'getManualCommand'])
      },
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async (args) => {
      const action = args.action;
      const res = await sidecarRequestFn('/cdp/action', {
        method: 'POST',
        body: { action },
        dataDir,
        timeoutMs: action === 'relaunchWithCdp' ? 15000 : 10000
      });

      if ((!res?.ok || res?.data?.ok === false) && action === 'getManualCommand' && res?.code === 'SIDECAR_UNAVAILABLE') {
        const command = manualLaunchCommand();
        return {
          content: [{ type: 'text', text: command }],
          structuredContent: {
            ok: true,
            action,
            command,
            fallback: true
          }
        };
      }

      if (!res?.ok || (action !== 'relaunchWithCdp' && res?.data?.ok === false)) {
        return buildSidecarErrorResult(res, 'CDP 运维操作失败', { ok: false });
      }

      const payload = res.data && typeof res.data === 'object' ? res.data : {};
      return {
        content: [{ type: 'text', text: payload.ok === false ? `CDP_WARN:${action}:${payload.reason || 'failed'}` : `CDP_OK:${action}` }],
        structuredContent: {
          ...payload,
          ok: payload.ok !== false,
          action
        }
      };
    }
  );

  // 单文件自包含 HTML 资源（零外部 CSP 域名，strict default-src 'none'）
  registerAppResource(
    server,
    '天工设置面板',
    APP_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    },
    async () => {
      const t0 = performance.now();
      const html = existsSync(htmlPath)
        ? readFileSync(htmlPath, 'utf8')
        : '<!doctype html><html lang="zh-CN"><body><p>天工界面资源尚未构建，请运行 npm run build。</p></body></html>';
      appendPerfDiag(dataDir, 'resource_read', {
        durationMs: Number((performance.now() - t0).toFixed(2)),
        bytes: Buffer.byteLength(html, 'utf8')
      });
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html
          }
        ]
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
  appendPerfDiag(dataDir, 'server_connected', { pluginRoot });

  if (process.env.TIANGONG_DISABLE_BG_UPDATER !== '1') {
    startBackgroundUpdater({ dataDir, pluginRoot });
  }
}
