/**
 * DSH 开发服务器托管：在宿主进程内运行天工的 supervisor，并把 5 个工具操作
 * 映射到同一套 dev-servers 能力上。
 *
 * 与 Antigravity 版的差别只在传输层：AG 走 Sidecar HTTP，DSH 直接调用进程内
 * supervisor；工具契约、配置合并、端口探测、进程树与环形日志全部复用共享实现。
 */

import { createServerSupervisor } from '../../modules/dev-servers/supervisor.mjs';
import { deleteServerConfig, upsertServerConfig } from '../../modules/dev-servers/config.mjs';
import { createDevServerToolSpecs } from '../../operations/dev-server-tools.mjs';
import { resolveCallWorkspace } from './runtime.mjs';

const MAX_EVENT_LOG = 200;

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * DSH 侧把 workspaceRoot 变成可选：省略时用当前会话工作区，
 * 与模型不必知道绝对路径的宿主体验一致。其余字段原样保留。
 */
function relaxWorkspaceRoot(parameters) {
  try {
    const cloned = JSON.parse(JSON.stringify(parameters));
    if (!cloned || typeof cloned !== 'object' || !cloned.properties || !cloned.properties.workspaceRoot) return parameters;
    cloned.properties.workspaceRoot = {
      ...cloned.properties.workspaceRoot,
      description: '工作区绝对路径；省略时使用当前会话工作区。'
    };
    if (Array.isArray(cloned.required)) {
      cloned.required = cloned.required.filter((name) => name !== 'workspaceRoot');
      if (cloned.required.length === 0) delete cloned.required;
    }
    return cloned;
  } catch {
    return parameters;
  }
}

/**
 * 进程内开发服务器服务。supervisor 延迟到首次使用时创建，未启用时零开销。
 */
export function createDevServerService(runtime) {
  let supervisor = null;
  let disposed = false;
  const recent = [];

  function settings() {
    try {
      return runtime.settings();
    } catch {
      return null;
    }
  }

  function ensureSupervisor() {
    if (disposed) throw codedError('天工开发服务器已停止', 'DISPOSED');
    if (supervisor) return supervisor;
    supervisor = createServerSupervisor({
      dataDir: runtime.host.dataDir,
      getSettings: () => settings(),
      onEvent: (event) => {
        if (recent.length >= MAX_EVENT_LOG) recent.shift();
        recent.push({ type: String(event && event.type ? event.type : 'event'), at: Date.now() });
        runtime.logger.log('devservers/event', { type: recent[recent.length - 1].type });
      }
    });
    runtime.logger.log('devservers/supervisor-ready', {});
    return supervisor;
  }

  async function request(path, options = {}) {
    const body = options && typeof options.body === 'object' && options.body !== null ? options.body : {};
    try {
      const sv = ensureSupervisor();
      switch (path) {
        case '/servers/list': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw codedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST');
          }
          return { ok: true, data: await sv.listWorkspace(body.workspaceRoot, { includeDetected: Boolean(body.includeDetected) }) };
        }
        case '/servers/configure': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw codedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST');
          }
          const action = body.action || 'upsert';
          if (action === 'delete') {
            const name = typeof body.name === 'string' && body.name.trim()
              ? body.name.trim()
              : (typeof body.config?.name === 'string' ? body.config.name.trim() : '');
            if (!name) throw codedError('待删除的服务名称 name 不能为空。', 'INVALID_REQUEST');
            const deleted = deleteServerConfig(body.workspaceRoot, name, {
              target: body.target || 'auto',
              dataDir: runtime.host.dataDir
            });
            if (deleted.deleted) await sv.stopServer(body.workspaceRoot, name);
            const listed = await sv.listWorkspace(body.workspaceRoot);
            return {
              ok: true,
              data: { saved: true, deleted: deleted.deleted, source: deleted.source, servers: listed.servers }
            };
          }
          if (action !== 'upsert') throw codedError(`不支持的配置操作 action：${String(action)}`, 'INVALID_ACTION');
          if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
            throw codedError('缺少合法的服务配置对象 config。', 'INVALID_REQUEST');
          }
          const upserted = upsertServerConfig(body.workspaceRoot, body.config, {
            target: body.target || 'launch.json',
            dataDir: runtime.host.dataDir
          });
          const listed = await sv.listWorkspace(body.workspaceRoot);
          return {
            ok: true,
            data: { saved: true, targetPath: upserted.targetPath, source: upserted.source, config: upserted.config, servers: listed.servers }
          };
        }
        case '/servers/start': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw codedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST');
          }
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const group = typeof body.group === 'string' ? body.group.trim() : '';
          if (!name && !group) throw codedError('缺少服务名称 name 或服务组名称 group。', 'INVALID_REQUEST');
          if (name && group) throw codedError('参数 name 与 group 互斥，请仅提供其中一项。', 'INVALID_PARAMS');
          const env = body.env && typeof body.env === 'object' && !Array.isArray(body.env) ? { env: body.env } : {};
          if (group) {
            return {
              ok: true,
              data: await sv.startGroup(body.workspaceRoot, group, { restart: Boolean(body.restart), timeoutSec: body.timeoutSec, ...env })
            };
          }
          return {
            ok: true,
            data: await sv.startServer(body.workspaceRoot, name, {
              restart: Boolean(body.restart),
              waitForReady: body.waitForReady !== false,
              timeoutSec: body.timeoutSec,
              ...env
            })
          };
        }
        case '/servers/stop': {
          const all = body.all === true;
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const group = typeof body.group === 'string' ? body.group.trim() : '';
          const modes = Number(all) + Number(Boolean(name)) + Number(Boolean(group));
          if (modes === 0) throw codedError('缺少服务名称 name、服务组名称 group 或 all: true。', 'INVALID_REQUEST');
          if (modes > 1) throw codedError('参数 name、group 与 all 互斥，请仅指定一种停止方式。', 'INVALID_PARAMS');
          if (all) {
            if (typeof body.workspaceRoot === 'string' && body.workspaceRoot.trim()) {
              const stopped = await sv.stopWorkspaceAll(body.workspaceRoot);
              return { ok: true, data: { stopped: stopped.stopped, servers: stopped.servers } };
            }
            return { ok: true, data: await sv.stopAll() };
          }
          if (group) {
            return { ok: true, data: await sv.stopGroup(body.workspaceRoot, group) };
          }
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw codedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST');
          }
          return { ok: true, data: await sv.stopServer(body.workspaceRoot, name) };
        }
        case '/servers/logs': {
          if (typeof body.workspaceRoot !== 'string' || !body.workspaceRoot.trim()) {
            throw codedError('缺少工作区路径 workspaceRoot。', 'INVALID_REQUEST');
          }
          if (typeof body.name !== 'string' || !body.name.trim()) {
            throw codedError('缺少服务名称 name。', 'INVALID_REQUEST');
          }
          return {
            ok: true,
            data: sv.getLogs(body.workspaceRoot, body.name, {
              sinceSeq: body.sinceSeq,
              tail: body.tail,
              stream: body.stream,
              grep: body.grep
            })
          };
        }
        default:
          throw codedError(`DSH 开发服务器不支持路径 ${path}`, 'UNSUPPORTED_PATH');
      }
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      runtime.logger.log('devservers/request-failed', { path, message });
      return { ok: false, code: String(error && error.code ? error.code : 'DEV_SERVER_FAILED'), error: message };
    }
  }

  return {
    client: { request },
    supervisor: () => ensureSupervisor(),
    specs: () => createDevServerToolSpecs({ request }),
    recentEvents: () => recent.slice(-20),
    ensureSupervisor,
    hasRunning: () => {
      try {
        return Boolean(supervisor && supervisor.hasRunningServers());
      } catch {
        return false;
      }
    },
    dispose() {
      disposed = true;
      try {
        supervisor?.dispose();
      } catch {
        // 卸载失败不阻断宿主
      }
      supervisor = null;
    }
  };
}

/** 把 5 个 dev_server_* 工具注册为 DSH 原生工具；门控由工具自身按设置判断。 */
export function registerDevServerTools(ctx, runtime) {
  const service = createDevServerService(runtime);
  runtime.devServers = service;
  const disposers = [];
  for (const spec of service.specs()) {
    try {
      const parameters = relaxWorkspaceRoot(spec.parameters);
      disposers.push(ctx.tools.register({
        name: spec.name,
        description: spec.description,
        parameters,
        output: {
          schema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false
          },
          render(_args, value) {
            return [{ type: 'text', text: value && typeof value.text === 'string' ? value.text : '' }];
          }
        },
        async execute(args, exec) {
          const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
          if (!input.workspaceRoot) {
            const workspace = resolveCallWorkspace(ctx, exec, '');
            if (workspace) input.workspaceRoot = workspace;
          }
          const result = await spec.run(input, { dataDir: runtime.host.dataDir });
          if (!result || !result.ok) {
            const error = new Error(result && result.text ? result.text : '开发服务器操作失败');
            error.code = result && result.structured && result.structured.code ? String(result.structured.code) : 'DEV_SERVER_FAILED';
            throw error;
          }
          return { text: String(result.text || '') };
        }
      }));
    } catch (error) {
      runtime.logger.log('devservers/tool-register-failed', { name: spec.name, error: String(error && error.message ? error.message : error) });
    }
  }
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
    service.dispose();
  };
}
