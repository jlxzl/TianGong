/**
 * 天工（TianGong）MCP 服务端
 * - 暴露 5 个模型可见开发服务器协同工具：`dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`
 *   工具契约、门控、请求转发与文本格式化统一由 src/operations/dev-server-tools.mjs 提供，DSH 宿主原生工具复用同一份实现
 * - 暴露 5 个即时记忆工具：`memory_save`、`memory_update`、`memory_forget`、`memory_get`、`memory_search`（按方案 §2.5 路由；
 *   memory_save 与 memory_get 在 mcp_config.json 声明为急加载）；工具契约、门控与文本格式化统一由
 *   src/operations/memory-tools.mjs 提供，DSH 宿主原生工具复用同一份实现，本文件不再保留第二份文案
 * - 设置与拦截日志主面板已迁移至 Sidecar 左侧栏原生注入，彻底脱离公网沙箱
 * - 进程启动后挂载 .unref() 后台静默自动更新轮询器（仅在配置启用且全部会话空闲时自动热更）
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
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
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { inspectServerPayload } from '../modules/dev-servers/credentials.mjs';
import { runProductMigration } from '../core/product-migration.mjs';
import { createDevServerToolSpecs } from '../operations/dev-server-tools.mjs';
import { jsonSchemaToZodRawShape } from '../operations/jsonschema-to-zod.mjs';
import { MEMORY_TOOL_SPECS } from '../operations/memory-tools.mjs';

// 记忆与开发服务器工具的结果格式化实现只存在于共享操作层，这里按原公开 API 原样转出
export {
  formatMemoryGetResult,
  formatMemorySaveResult,
  formatMemorySearchResult
} from '../operations/memory-tools.mjs';
export {
  formatDevServerListSummary,
  formatDevServerLogsResult,
  formatDevServerLogsSummary
} from '../operations/dev-server-tools.mjs';

export const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.25.5';
const PRODUCT_MIGRATION_DELAY_MS = 5000;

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

/**
 * 共享操作层的中性结果（{ ok, text, structured }）组装成 MCP 工具返回结构
 */
function toMcpToolResult(result) {
  const content = [{ type: 'text', text: result.text }];
  return result.ok
    ? { content, structuredContent: result.structured }
    : { isError: true, content, structuredContent: result.structured };
}

/**
 * 启动请求的 HTTP 等待预算：与重构前 dev_server_start 内的计算保持一致
 * 共享操作层只描述业务超时参数（timeoutSec），传输层等待预算由各宿主执行器决定
 */
function resolveDevServerStartTimeoutMs(dataDir, body) {
  const configuredReadySec = Number(loadSettings({ dataDir })?.modules?.devServers?.readyTimeoutSec) || 30;
  const effectiveTimeoutSec = body?.timeoutSec || configuredReadySec || 30;
  return body?.group
    ? Math.min(300, effectiveTimeoutSec * 3 + 15) * 1000
    : (effectiveTimeoutSec + 10) * 1000;
}

/**
 * 把共享操作层要求的最小执行器接口 request(path, { method, body }) 适配到 AG 的 sidecarRequestFn：
 * 只补本宿主需要的 dataDir 与启动请求 HTTP 超时预算，业务参数与结果整形全部留在共享层
 */
function createSidecarClient(sidecarRequestFn, dataDir) {
  return {
    request(path, options = {}) {
      const method = options.method || 'POST';
      const body = options.body;
      return sidecarRequestFn(path, {
        method,
        body,
        dataDir,
        ...(path === '/servers/start' ? { timeoutMs: resolveDevServerStartTimeoutMs(dataDir, body) } : {})
      });
    }
  };
}

/**
 * 按共享操作层的契约注册 5 个开发服务器协同工具：JSON Schema 由 jsonschema-to-zod 转成 zod raw shape，
 * 门控、请求转发、结果整形与文本格式化全部走 spec.run，本文件不再持有第二份描述或格式化实现
 */
function registerDevServerTools(server, client, dataDir) {
  for (const spec of createDevServerToolSpecs(client)) {
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: jsonSchemaToZodRawShape(spec.parameters)
      },
      async (args) => toMcpToolResult(await spec.run(args, { dataDir }))
    );
  }
}

/**
 * 按共享操作层的契约注册 5 个即时记忆工具：JSON Schema 由 jsonschema-to-zod 转成 zod raw shape，
 * 门控、业务调用与文本格式化全部走 spec.run，本文件不再持有第二份描述或格式化实现
 */
function registerMemoryTools(server, dataDir) {
  for (const spec of MEMORY_TOOL_SPECS) {
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: jsonSchemaToZodRawShape(spec.parameters)
      },
      async (args) => toMcpToolResult(await spec.run(args, { dataDir }))
    );
  }
}

// 注册信息和输入模型不变，统一保护正常、失败和分组操作的两种模型输出。
// SDK 在调用业务处理函数前就可能拒绝参数，并把原输入写进校验错误。
class TianGongMcpServer extends McpServer {
  registerTool(name, definition, handler) {
    const inspect = name.startsWith('dev_server_') ? inspectServerPayload : redactCredentialsDeep;
    return super.registerTool(name, definition, async (...args) => {
      const result = await handler(...args);
      const safe = inspect(result);
      return safe.failed ? this.createToolError('凭据检查失败，已隐藏工具结果。') : safe.value;
    });
  }

  createToolError(message) {
    // Zod 默认会在未知字段错误中列出原始键名。不要把用户输入拼进提示。
    if (/Invalid arguments for tool memory_(?:save|update)\b/i.test(message) &&
        /unrecognized_keys|unrecognized key/i.test(message)) {
      return super.createToolError('提醒条件含未知字段。triggers 支持 errorCategories、commands、paths、keywords、behaviors。');
    }
    return super.createToolError(redactCredentialText(message));
  }
}

/**
 * 构建天工 MCP Server 实例（导出供单元测试与 CLI 复用）
 */
export function createTianGongMcpServer(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir || parseCliArg('--data-dir'));
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const sidecarRequestFn = options.sidecarRequestFn || requestSidecar;
  const version = readInstalledVersion(pluginRoot, FALLBACK_VERSION);

  const server = new TianGongMcpServer({
    name: 'tiangong',
    version
  });

  // 以下 5 个 dev_server_* 工具对模型可见，受 settings.modules.devServers.agentToolsEnabled 实时门控
  registerDevServerTools(server, createSidecarClient(sidecarRequestFn, dataDir), dataDir);

  registerMemoryTools(server, dataDir);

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
  if (process.env.TIANGONG_DISABLE_PRODUCT_MIGRATION !== '1') {
    // 产品迁移幂等且有跨进程锁：Sidecar 未运行时由 MCP 进程兜底执行一次
    const migrationTimer = setTimeout(() => {
      try {
        runProductMigration({ dataDir });
      } catch {
        // Fail-Open
      }
    }, PRODUCT_MIGRATION_DELAY_MS);
    if (typeof migrationTimer.unref === 'function') migrationTimer.unref();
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
