/**
 * DSH 控制台接口：给天工客户端（会话面板 / 设置页）读取与操作宿主侧数据。
 *
 * 只注册一条同源 POST 路由 `/tg/api`：
 * - 默认鉴权为宿主 required（只接受已认证浏览器 Peer）；
 * - 请求体 `{ op, args }`，响应 `{ ok, data }` 或 `{ ok: false, code, message }`；
 * - 所有操作都做参数校验与脱敏，失败不抛到宿主。
 */

import { getConsoleOp, registerConsoleOp } from './console-ops.mjs';
import { redactCredentialText, redactSensitiveText } from '../../core/privacy-redact.mjs';

/** 错误文案出网前脱敏：异常消息可能带凭据或本机路径。 */
function redactMessage(text) {
  try {
    return redactSensitiveText(redactCredentialText(String(text || '')), {});
  } catch {
    return '[已脱敏:规则异常]';
  }
}

const MAX_BODY_BYTES = 256 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 256 KB'));
        try {
          req.destroy();
        } catch {
          // 忽略
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (error) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  try {
    const body = JSON.stringify(value);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.end(body);
  } catch {
    try {
      res.statusCode = 500;
      res.end('{"ok":false,"message":"序列化失败"}');
    } catch {
      // 响应已关闭
    }
  }
}

/**
 * 创建请求处理器（纯函数式，便于单测）。
 * @param {object} runtime 宿主运行时
 * @param {{ log?: Function }} [options]
 */
export function createConsoleHandler(runtime, options = {}) {
  const log = typeof options.log === 'function' ? options.log : runtime.logger.log;
  return async function handleConsoleRequest(req, res, peer) {
    try {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '只接受 POST' });
        return;
      }
      if (!peer) {
        sendJson(res, 403, { ok: false, code: 'PEER_REQUIRED', message: '需要已认证的浏览器会话' });
        return;
      }
      const body = await readJsonBody(req);
      const op = String(body && body.op ? body.op : '').trim();
      const args = body && typeof body.args === 'object' && body.args !== null ? body.args : {};
      if (!op) {
        sendJson(res, 400, { ok: false, code: 'OP_REQUIRED', message: '缺少 op' });
        return;
      }
      const data = await runConsoleOp(runtime, op, args);
      sendJson(res, 200, { ok: true, data });
    } catch (error) {
      const message = redactMessage(String(error && error.message ? error.message : error));
      const code = String(error && error.code ? error.code : 'CONSOLE_ERROR');
      log('console/error', { code, message });
      sendJson(res, code === 'UNKNOWN_OP' ? 404 : 500, { ok: false, code, message });
    }
  };
}

async function runConsoleOp(runtime, op, args) {
  const entry = getConsoleOp(op);
  if (!entry) {
    const error = new Error(`未知操作：${op}`);
    error.code = 'UNKNOWN_OP';
    throw error;
  }
  const result = await entry.handler(runtime, args);
  return result;
}

/** 注册 `/tg/api` 路由；webServer 缺失时返回空 disposer（Fail-Open）。 */
export function registerConsoleRoute(ctx, runtime) {
  const disposers = [];
  try {
    ctx.inject(['webServer'], (scoped) => {
      try {
        disposers.push(scoped.webServer.register({
          kind: 'exact',
          path: '/tg/api',
          auth: 'required',
          handler: createConsoleHandler(runtime)
        }));
        runtime.logger.log('console/route-ready', { path: '/tg/api' });
      } catch (error) {
        runtime.logger.log('console/route-failed', { error: String(error && error.message ? error.message : error) });
      }
    });
  } catch (error) {
    runtime.logger.log('console/inject-failed', { error: String(error && error.message ? error.message : error) });
  }
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/** 供子系统注册具体操作（见 console-ops.mjs）。 */
export { registerConsoleOp };
