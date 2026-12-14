/**
 * DSH 记忆台：把天工既有的记忆控制台操作接到 DSH 的控制台接口上。
 *
 * 复用 Antigravity Sidecar 使用的同一份实现（`src/sidecar/memory-console-rpc.mjs`），
 * 因此记忆台、外部来源导入、技能库、规则接入、迁移状态在两端行为一致；
 * DSH 侧只提供宿主事实（数据目录、设置、已知工作区）与事件广播。
 */

import { createMemoryConsoleRpc } from '../../sidecar/memory-console-rpc.mjs';
import { registerConsoleOp } from './console-ops.mjs';

const METHOD_PREFIXES = ['evolution.', 'external.', 'skills.', 'rules.', 'migration.', 'policy.', 'silent.', 'review.'];

/**
 * 记忆台方法（记忆列表/详情/编辑、外部来源、技能库、规则接入、迁移状态）由
 * `src/sidecar/memory-console-rpc.mjs` 实现，与 AG 面板共用同一份逻辑。
 * 该模块不依赖 Antigravity 数据库、CDP 或语言服务器。
 */

function codedError(message, code, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = status;
  return error;
}

function knownWorkspaces(runtime) {
  try {
    const file = runtime.host.dataDir ? runtime.host.dataDir : '';
    if (!file) return [];
    // 只返回本宿主记录过的项目目录，不扫描 Antigravity 数据库。
    return Array.isArray(runtime.knownWorkspaces) ? runtime.knownWorkspaces : [];
  } catch {
    return [];
  }
}

/**
 * 创建记忆台 RPC 适配器。任何构造失败都返回 null，由调用方降级。
 */
export function createMemoryConsole(runtime) {
  try {
    return createMemoryConsoleRpc({
      dataDir: runtime.host.dataDir,
      appDataDir: '',
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || '',
      getServiceWorkers: () => ({}),
      getSettings: () => runtime.settings(),
      collectKnownWorkspaces: () => knownWorkspaces(runtime),
      broadcastEvolutionUpdated: (meta) => runtime.logger.log('memory-console/changed', { action: meta?.action || '' }),
      createInvalidParamsError: (message) => codedError(message, 'INVALID_PARAMS'),
      createCodedError: (message, code, status) => codedError(message, code || 'ERROR', status || 400)
    });
  } catch (error) {
    runtime.logger.log('memory-console/unavailable', { error: String(error && error.message ? error.message : error) });
    return null;
  }
}

/**
 * 注册控制台操作：`memory.console.handle` 统一入口。
 * 参数 `{ method, params }`，方法名必须在允许前缀内且由记忆台实现声明。
 */
export function registerMemoryConsoleOps(runtime) {
  const rpc = createMemoryConsole(runtime);
  if (!rpc) {
    return registerConsoleOp('memory.console.status', () => ({ available: false, reason: '记忆台实现不可用' }));
  }
  const dispose = registerConsoleOp('memory.console.handle', async (_rt, args) => {
    // 记忆台一次只处理一个方法：同时接受 { method, params } 与 { op, args } 两种形状，
    // 便于不同客户端复用同一入口。
    const source = args && typeof args === 'object' ? args : {};
    const method = String(source.method || source.op || '').trim();
    if (!method) throw codedError('缺少 method', 'INVALID_PARAMS');
    if (!METHOD_PREFIXES.some((prefix) => method.startsWith(prefix))) {
      throw codedError(`不允许的记忆台方法：${method}`, 'METHOD_NOT_ALLOWED', 403);
    }
    if (!rpc.handles(method)) throw codedError(`未知的记忆台方法：${method}`, 'UNKNOWN_METHOD', 404);
    const rawParams = source.params !== undefined ? source.params : source.args;
    const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {};
    return rpc.dispatch(method, params);
  });
  const disposeStatus = registerConsoleOp('memory.console.status', () => ({ available: true }));
  return () => {
    disposeStatus();
    dispose();
  };
}
