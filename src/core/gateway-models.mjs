// 设置保存网关完整模型 ID，只有派工入口使用当前唯一匹配的工具参数。
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const modelId = /^[\w.-]+(?:\/[\w.+-]+)+(?:\:[\w-]+)?$/;
export const gatewayTiers = ['pro', 'flash', 'flash_lite', 'inherit'];
const cleanId = value => typeof value === 'string' && value.length <= 128 && modelId.test(value) ? value : '';

export function readGateway(home = homedir()) {
  try {
    const file = join(home, '.antigravity', 'settings.json');
    if (statSync(file).size > 1048576) return null;
    const { models, gateway } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (gateway?.enabled !== true || !models) return null;
    const tiers = {};
    for (const key of ['flash', 'flashLite', 'pro']) {
      const ids = models.tiers?.[key];
      if (Array.isArray(ids)) {
        // 不能过滤掉无效候选后把有歧义的档位误认成唯一绑定。
        const valid = ids.every(id => cleanId(id));
        tiers[key === 'flashLite' ? 'flash_lite' : key] = valid ? [...new Set(ids)] : [];
      }
    }
    return { defaultId: cleanId(models.defaultModelId), tiers,
      localList: typeof models.listSource === 'string' && /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/v1\/models\?format=antigravity$/.test(models.listSource) ? models.listSource : '' };
  } catch { return null; }
}

export function parseMagpieModels(output) {
  const models = new Map();
  for (const line of output.split(/\r?\n/)) {
    const row = /^\s*([\w.-]+\/[\w.+/-]+)\s{2,}(.{1,100}?)(?:\s{2,}([a-z]+(?:\/[a-z]+)*))?\s*$/.exec(line);
    if (!row || !cleanId(row[1]) || /[<>\x00-\x1f]|:\/\//.test(row[2])) continue;
    const efforts = (row[3] || '').split('/').filter(v => /^(none|minimal|low|medium|high|xhigh|max)$/.test(v));
    models.set(row[1], { id: row[1], label: row[2].trim(), efforts });
    if (models.size >= 256) break;
  }
  return [...models.values()];
}

// 只读宿主已配置的本机清单，不传凭据，不跟随重定向。只用 ID 标注差异，不扩展 Magpie 授权范围。
async function readDesktopIds(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok || !response.body) throw new Error('桌面目录不可用');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1048576) throw new Error('桌面目录过大');
    chunks.push(chunk);
  }
  const { list } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(list)) throw new Error('桌面目录格式异常');
  return new Set(list.map(item => cleanId(item?.modelId)).filter(Boolean));
}

let cached, pending;
export async function refreshGatewayCatalog() {
  const state = readGateway();
  if (!state?.localList) return;
  const key = JSON.stringify(state);
  if (pending?.key === key) return pending.promise;
  const exe = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'magpie', 'magpie.com') : 'magpie';
  const invoke = async args => (await run(exe, args, { timeout: 12000, windowsHide: true, maxBuffer: 512 * 1024, cwd: homedir() })).stdout;
  const request = { key };
  pending = request;
  request.promise = (async () => {
    try {
      const [agent, directory, desktop] = await Promise.all([
        invoke(['antigravity']), invoke(['models', 'antigravity']), readDesktopIds(state.localList).catch(() => null)
      ]);
      if (!/^\s*Antigravity\s+magpie\//m.test(agent)) throw new Error('未连接 Magpie');
      const models = parseMagpieModels(directory);
      if (!models.length) throw new Error('无可用目录');
      if (pending === request) cached = { key, models, desktop, fetchedAt: Date.now(), source: 'magpie' };
    } catch {
      if (pending === request) {
        const prior = cached?.key === key ? cached : { key, source: 'gateway', fetchedAt: 0, models: [] };
        cached = { ...prior, failedAt: Date.now() };
      }
    } finally { if (pending === request) pending = null; }
  })();
  return request.promise;
}

export function gatewayCatalog(state) {
  const hit = cached?.key === JSON.stringify(state) ? cached : null;
  if (state.localList && (!hit || (hit.failedAt ? Date.now() - hit.failedAt > 10000 : Date.now() - hit.fetchedAt > 60000))) void refreshGatewayCatalog();
  const bound = Object.values(state.tiers).filter(ids => ids.length === 1).flat();
  const models = (hit?.models || []).map(m => ({ ...m, efforts: [...m.efforts] }));
  // 初次加载或 CLI 不可用时，只展示配置明确列出的组合。
  if (!models.length) {
    for (const full of new Set([state.defaultId, ...bound].filter(Boolean))) {
      const [id, effort] = full.split(':');
      let item = models.find(m => m.id === id);
      if (!item) models.push(item = { id, label: id, efforts: [] });
      if (effort) item.efforts.push(effort);
    }
  }
  const desktop = hit?.desktop ? models.flatMap(m => [m.id, ...m.efforts.map(e => `${m.id}:${e}`)]).filter(id => hit.desktop.has(id)) : null;
  return { models, effortLabels: { none: '关闭', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' },
    source: hit?.source || 'gateway', fetchedAt: hit?.fetchedAt || 0,
    gateway: { defaultId: state.defaultId, bound: [...new Set(bound)], desktop,
      stale: Boolean(hit?.failedAt && hit.models.length), failed: Boolean(hit?.failedAt) } };
}

export const unboundGateway = '未绑定';

function uniqueTarget(state, tier) {
  const ids = state.tiers[tier];
  return ids?.length === 1 ? ids[0] : '';
}

export function sanitizeGatewayRouting(raw = {}, state = readGateway()) {
  // 迁移旧设置时仅接受单一映射。默认主模型不代表当前会话，更不能替代未配置的派工模型。
  const choice = (value, fallback) => {
    const id = value ?? fallback;
    if (gatewayTiers.includes(id)) return state ? uniqueTarget(state, id) : id;
    return cleanId(id);
  };
  const roles = {};
  for (const role of ['l1Core', 'codeReviewer', 'lightReviewer', 'visualReviewer', 'l2Worker', 'fixer', 'monitor']) {
    roles[role] = choice(raw?.roles?.[role], ['l1Core', 'codeReviewer', 'fixer'].includes(role) ? 'pro' : 'flash');
  }
  const researchSubagentModel = choice(raw?.researchSubagentModel, 'flash');
  return { roles, researchSubagentModel, workflowModel: choice(raw?.workflowModel, researchSubagentModel) };
}

// 只把本次读取的宿主映射绑定在运行时角色对象上，不接纳配置导入的回执映射。
const roleGateways = new WeakMap();
export function gatewayForRoles(roles) { return roleGateways.get(roles); }
export function projectRouting(settings, state = readGateway()) {
  if (!state) return settings;
  const qg = settings.modules.quotaGuard;
  qg.nativeRouting = qg.modelRouting;
  const selection = qg.gatewayRouting = sanitizeGatewayRouting(qg.gatewayRouting, state);
  const resolve = id => id && gatewayTiers.find(tier => uniqueTarget(state, tier) === id) || unboundGateway;
  const roles = Object.fromEntries(Object.entries(selection.roles).map(([key, id]) => [key, resolve(id)]));
  qg.modelRouting = { ...qg.modelRouting, gateway: true, roles,
    researchSubagentModel: resolve(selection.researchSubagentModel), workflowModel: resolve(selection.workflowModel) };
  roleGateways.set(qg.modelRouting.roles, state);
  return settings;
}
