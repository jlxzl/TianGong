/**
 * 天工（TianGong）MCP App 服务端
 * - 仅暴露 1 个模型可见的极短打开入口工具 `open_tiangong`，同时声明 global + aux_pane 双入口
 * - 其余配置/配额/日志/更新工具全部配置 visibility: ["app"]，对模型完全不可见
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
import { readQuotaSamples } from '../core/antigravity-db.mjs';
import {
  readInstalledVersion,
  readUpdateState,
  runUpdateCheck,
  runUpdateInstall,
  startBackgroundUpdater
} from '../core/updater.mjs';

export const APP_URI = 'ui://tiangong/app.html';
export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.4.1';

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
    updateState,
    catalog: {
      models: MODEL_CATALOG,
      effortLabels: EFFORT_LABELS,
      researchSubagentModels: RESEARCH_SUBAGENT_MODELS
    }
  };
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
  const version = readInstalledVersion(pluginRoot, FALLBACK_VERSION);

  const server = new McpServer({
    name: 'tiangong',
    version
  });

  // 唯一对模型可见的极短打开入口（同时挂载 global 主栏与 aux_pane 侧边栏）
  registerAppTool(
    server,
    'open_tiangong',
    {
      title: '天工',
      description: '打开天工（TianGong）设置与额度守卫拦截日志面板。',
      inputSchema: {
        tab: z.enum(['quota-guard', 'events']).optional()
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
      const initialTab = args?.tab === 'events' ? 'events' : 'quota-guard';
      appendPerfDiag(dataDir, 'open_tiangong', {
        durationMs: Number((performance.now() - t0).toFixed(2)),
        initialTab,
        argKeys: Object.keys(args || {})
      });
      return {
        content: [{ type: 'text', text: '已打开天工设置与额度守卫面板。' }],
        structuredContent: {
          initialTab,
          ...state
        }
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
      const totalSavedUsd = Number(
        events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
      );
      return {
        content: [{ type: 'text', text: `EVENTS:${events.length}` }],
        structuredContent: { events, totalSavedUsd }
      };
    }
  );

  registerAppTool(
    server,
    'tg_clear_events',
    {
      title: '清空天工拦截日志',
      description: '清空 ${PLUGIN_DATA}/events.jsonl 中的历史拦截记录。',
      inputSchema: {},
      _meta: {
        ui: { visibility: ['app'] }
      }
    },
    async () => {
      const cleared = clearEvents({ dataDir });
      return {
        content: [{ type: 'text', text: cleared ? 'CLEARED' : 'FAILED' }],
        structuredContent: { cleared, events: [], totalSavedUsd: 0 }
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
