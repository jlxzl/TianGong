/**
 * Language Server 环回地址校验（纯函数，零宿主依赖）。
 *
 * 该函数原先定义在 `quota-sampler.mjs`，与 Antigravity 数据库访问层同模块，
 * 导致任何只需要「校验 LS 地址」的调用方（提炼引擎等）都会把整个 AG 采样器连同
 * 本地数据库层打进自己的产物。这里抽出纯逻辑：Antigravity 侧行为逐字保持不变，
 * 非 Antigravity 宿主也可以只引用校验函数。
 */

export const DEFAULT_LS_ADDRESS = 'localhost:5387';

const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * 校验并标准化 Antigravity Language Server 本机环回地址（防 SSRF / 畸形环境变量）
 */
export function resolveSafeLsOrigin(rawAddress = DEFAULT_LS_ADDRESS) {
  const trimmed = String(rawAddress || '').trim() || DEFAULT_LS_ADDRESS;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) return null;
  const portNum = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  return `${parsed.protocol}//${parsed.host}`;
}
