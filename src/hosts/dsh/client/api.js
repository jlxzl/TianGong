/**
 * 天工 DSH 客户端共享模块：`/tg/api` 调用封装 + 三处面板共用的展示基元。
 *
 * ## 接口契约（依据 src/hosts/dsh/console-api.mjs，已核实的宿主实现）
 *
 * - 地址：同源 `POST /tg/api`，请求体 `{ op, args }`，`args` 必须是对象；
 * - 成功：HTTP 200 + `{ ok: true, data }`，`data` 由具体操作决定；
 * - 失败：HTTP 4xx/5xx + `{ ok: false, code, message }`，
 *   已核实的状态码：`PEER_REQUIRED`（403，需要已认证浏览器会话）、`METHOD_NOT_ALLOWED`（405）、
 *   `OP_REQUIRED`（400）、`UNKNOWN_OP`（404，宿主没注册该操作）、`CONSOLE_ERROR`（500，操作内部抛错）。
 *   具体操作还会抛自己的业务码，例如 `INVALID_ARGUMENT`、`VERSION_CONFLICT`、`PROPOSAL_NOT_FOUND`、
 *   `PROPOSAL_CHANGED`、`SELF_EVOLVE_BLOCKED`、`UNKNOWN_METHOD`、`METHOD_NOT_ALLOWED`、`READ_ONLY`、
 *   `INVALID_TIER`、`LOCKED`（见 console-ops.mjs 与 memory-console-rpc.mjs）。
 *
 * ## 失败口径
 *
 * 网络错误、超时、响应不是 JSON、以及 `ok !== true` 一律抛 {@link ConsoleApiError}；
 * 面板必须把失败显示为「明确的失败原因」，绝不用 0、空数组或空字符串冒充真实数据。
 *
 * ## 为什么展示基元也放在这里
 *
 * 设置页（index.js）、费用卡片、演进面板、记忆分栏是四个独立 React 组件，
 * 却共用同一套卡片 / 字段 / 按钮 / 提示的外观。放在本文件可以避免四份平行样式，
 * 也保证主题变量只在一个地方被引用（`--dsw-alias-*`，不引入第二种取色方式）。
 */

import React from 'react';

/** 控制台路由地址（宿主注册的同源 POST 路由）。 */
export const API_PATH = '/tg/api';

/** 默认超时：宿主会扫描会话事件，留足余量但仍要防止面板永久转圈。 */
export const DEFAULT_TIMEOUT_MS = 20000;

/** 常见错误码的中文说明；只用于补充提示，原始 message 始终照原样展示。 */
export const CONSOLE_CODE_HINTS = Object.freeze({
  TIMEOUT: '宿主没有在超时时间内应答，可稍后重试；逐会话统计的操作在数据多时较慢。',
  NETWORK: '没有连上宿主控制台，确认页面来自 DSH 宿主、且插件已启用。',
  BAD_RESPONSE: '宿主返回的不是 JSON，通常是路由被其它中间件接管。',
  PEER_REQUIRED: '当前浏览器会话未通过宿主认证，请重新登录或刷新页面。',
  METHOD_NOT_ALLOWED: '宿主只接受 POST；记忆台也用它拒绝不在允许前缀内的方法。',
  OP_REQUIRED: '客户端没有给出操作名，属于调用错误。',
  UNKNOWN_OP: '宿主没有注册这个操作：插件版本不匹配，或对应子系统未装配。',
  UNKNOWN_METHOD: '记忆台没有这个方法：宿主版本不支持该功能。',
  INVALID_ARGUMENT: '参数不合法，操作未执行。',
  INVALID_PARAMS: '参数不合法，操作未执行。',
  INVALID_TIER: '面板只能在 T0–T2 之间调档；T3、T4 需要走升档提案。',
  READ_ONLY: '外部记忆只读，需要先转为天工记忆。',
  LOCKED: '天工数据目录被其它进程占用锁，稍后重试。',
  VERSION_CONFLICT: '这条数据已被改动，请刷新后重试（原件未被覆盖）。',
  PROPOSAL_NOT_FOUND: '收件箱里没有这条提案，可能已被其它窗口处理。',
  PROPOSAL_CHANGED: '提案状态已变化，原件保持不变。',
  SCOPE_MISMATCH: '提案与本机工作区不匹配，未执行。',
  DECIDE_FAILED: '审批未完成，原件保持不变。',
  SELF_EVOLVE_BLOCKED: '提炼回合内不能再触发新的语义提炼回合。',
  SYNC_FAILED: '同步未完成，检查记忆文件与目录权限。'
});

/** 一次控制台调用的失败：带宿主错误码、HTTP 状态与原始细节。 */
export class ConsoleApiError extends Error {
  /**
   * @param {string} message 面向使用者的中文说明
   * @param {{ code?: string, status?: number, detail?: string }} [info] 宿主错误码、HTTP 状态与细节
   */
  constructor(message, info = {}) {
    super(String(message || '控制台调用失败'));
    this.name = 'ConsoleApiError';
    this.code = String(info.code || 'CONSOLE_ERROR');
    this.status = Number.isFinite(Number(info.status)) ? Number(info.status) : 0;
    this.detail = String(info.detail || '');
  }
}

function errorText(error) {
  return error && error.message ? String(error.message) : String(error);
}

/**
 * 调一次控制台操作；失败一律抛 {@link ConsoleApiError}。
 * @param {string} op 操作名，例如 `status`、`insights.cost`
 * @param {object} [args] 操作参数（对象，缺省 `{}`）
 * @param {{ timeoutMs?: number }} [options] 超时覆盖
 * @returns {Promise<unknown>} 响应里的 `data`
 */
export async function callConsole(op, args = {}, options = {}) {
  const name = String(op || '').trim();
  if (!name) throw new ConsoleApiError('缺少操作名', { code: 'OP_REQUIRED' });
  const requested = Number(options && options.timeoutMs);
  const timeoutMs = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : 0;

  let response;
  try {
    response = await fetch(API_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: name, args: args && typeof args === 'object' ? args : {} }),
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (error) {
    if (controller && controller.signal.aborted) {
      throw new ConsoleApiError(`请求超时（${timeoutMs} 毫秒）`, { code: 'TIMEOUT' });
    }
    throw new ConsoleApiError('无法连接天工控制台（/tg/api 不可达）', { code: 'NETWORK', detail: errorText(error) });
  } finally {
    if (timer) clearTimeout(timer);
  }

  let text = '';
  try {
    text = await response.text();
  } catch (error) {
    if (controller && controller.signal.aborted) {
      throw new ConsoleApiError(`请求超时（${timeoutMs} 毫秒）`, { code: 'TIMEOUT' });
    }
    throw new ConsoleApiError('读取控制台响应失败', { code: 'NETWORK', detail: errorText(error) });
  }

  let payload = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ConsoleApiError('控制台返回的不是合法 JSON', { code: 'BAD_RESPONSE', status: response.status });
    }
  }
  if (!payload || payload.ok !== true) {
    const message = payload && payload.message ? String(payload.message) : `请求失败（HTTP ${response.status}）`;
    throw new ConsoleApiError(message, {
      code: payload && payload.code ? String(payload.code) : 'CONSOLE_ERROR',
      status: response.status
    });
  }
  return payload.data;
}

/**
 * 不抛错的调用：失败折成 `{ ok:false, error }`，供面板把「不可用」与「空数据」区分开。
 * @param {string} op 操作名
 * @param {object} [args] 操作参数
 * @param {{ timeoutMs?: number }} [options] 超时覆盖
 * @returns {Promise<{ ok: boolean, data: unknown, error: ConsoleApiError | null }>}
 */
export async function tryConsole(op, args = {}, options = {}) {
  try {
    return { ok: true, data: await callConsole(op, args, options), error: null };
  } catch (error) {
    const failure = error instanceof ConsoleApiError
      ? error
      : new ConsoleApiError(errorText(error), { code: 'CONSOLE_ERROR' });
    return { ok: false, data: null, error: failure };
  }
}

/**
 * 把任意异常折成 `{ code, message, hint }`，供界面统一展示。
 * @param {unknown} error 捕获到的异常
 */
export function describeError(error) {
  const code = error && error.code ? String(error.code) : 'CONSOLE_ERROR';
  return {
    code,
    message: errorText(error),
    hint: CONSOLE_CODE_HINTS[code] || ''
  };
}

/* ------------------------------ 数值与时间 ------------------------------ */

/** 千分位整数；非数字按 0（用于 token 计数这类确定有值的字段）。 */
export function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return Math.trunc(n).toLocaleString('zh-CN');
}

/** 比率转百分比，保留一位小数；`null`/非数字返回空串（不冒充 0%）。 */
export function formatRatio(value, digits = 1) {
  const n = Number(value);
  if (value === null || value === undefined || !Number.isFinite(n)) return '';
  return `${(n * 100).toFixed(Math.max(0, Math.min(4, digits)))}%`;
}

/** 金额：保留最少必要小数，最多 6 位；用于按币种分列的估算费用。 */
export function formatAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  const fixed = n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return fixed === '' ? '0' : fixed;
}

/** 本地时间：`YYYY-MM-DD HH:mm`（无效输入返回空串）。 */
export function formatDateTime(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 工作区哈希缩写：保留前 8 位，避免长哈希把一行撑爆。 */
export function formatShortHash(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.length <= 8 ? text : `${text.slice(0, 8)}`;
}

/* ------------------------------ 展示基元 ------------------------------ */

/** 全站唯一的样式表：只用宿主主题变量，不引入第二套取色。 */
export const styles = {
  card: {
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-layer-1)',
    padding: '12px 14px',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px'
  },
  header: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: '8px'
  },
  title: { fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  subTitle: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
  row: { display: 'flex', gap: '8px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)', alignItems: 'baseline' },
  label: { minWidth: '96px', color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' },
  value: { color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all', flex: '1 1 auto' },
  hint: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 },
  error: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)', lineHeight: 1.6 },
  ok: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)', lineHeight: 1.6 },
  warn: { fontSize: '12px', color: 'var(--dsw-alias-state-warn-primary)', lineHeight: 1.6 },
  actions: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' },
  button: {
    fontSize: '12px',
    lineHeight: 1.4,
    padding: '4px 10px',
    borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    cursor: 'pointer'
  },
  buttonActive: {
    border: '1px solid var(--dsw-alias-brand-primary)',
    color: 'var(--dsw-alias-brand-primary)'
  },
  buttonDanger: {
    border: '1px solid var(--dsw-alias-state-error-primary)',
    color: 'var(--dsw-alias-state-error-primary)'
  },
  buttonDisabled: {
    opacity: 0.5,
    cursor: 'default'
  },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: '13px' },
  th: {
    textAlign: 'left',
    fontWeight: 600,
    color: 'var(--dsw-alias-label-secondary)',
    borderBottom: '1px solid var(--dsw-alias-border-l1)',
    padding: '4px 8px 4px 0'
  },
  td: {
    color: 'var(--dsw-alias-label-primary)',
    borderBottom: '1px solid var(--dsw-alias-border-l2)',
    padding: '4px 8px 4px 0',
    verticalAlign: 'top'
  },
  pre: {
    margin: 0,
    maxHeight: '220px',
    overflow: 'auto',
    fontSize: '12px',
    lineHeight: 1.5,
    color: 'var(--dsw-alias-label-primary)',
    background: 'var(--dsw-alias-bg-layer-2)',
    borderRadius: '6px',
    padding: '8px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all'
  },
  list: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '6px' },
  itemBox: {
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: '6px',
    padding: '6px 8px',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px'
  }
};

/** 一张卡片：标题 + 可选右上角动作 + 内容。 */
export function Card(props) {
  return React.createElement('section',
    { style: styles.card },
    React.createElement('div', { style: styles.header },
      React.createElement('div', { style: styles.title }, props.title),
      props.extra || null),
    props.children);
}

/** 一行「字段：值」；值为空时显示 `empty`，不显示 0 或空串冒充数据。 */
export function Field(props) {
  const value = props.value === null || props.value === undefined || props.value === '' ? (props.empty || '不可知') : props.value;
  return React.createElement('div', { style: styles.row },
    React.createElement('span', { style: styles.label }, props.label),
    React.createElement('span', { style: props.mono === false ? styles.value : { ...styles.value, fontVariantNumeric: 'tabular-nums' } }, value));
}

/** 统一的小号提示行（`tone` 取 hint / error / ok / warn）。 */
export function Notice(props) {
  const style = styles[props.tone] || styles.hint;
  return React.createElement('div', { style }, props.children);
}

/** 按钮：`tone` 取 normal / active / danger；`busy` 时禁用并显示等待文案。 */
export function ActionButton(props) {
  const base = props.tone === 'danger' ? { ...styles.button, ...styles.buttonDanger }
    : props.tone === 'active' ? { ...styles.button, ...styles.buttonActive }
      : styles.button;
  const disabled = props.busy === true || props.disabled === true;
  return React.createElement('button', {
    type: 'button',
    style: disabled ? { ...base, ...styles.buttonDisabled } : base,
    disabled,
    onClick: disabled ? undefined : props.onClick
  }, props.busy === true && props.busyText ? props.busyText : props.children);
}
