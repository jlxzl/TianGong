// 网关只提供主会话目录。派工走宿主档位，禁止把展示名或供应商 ID 拼成工具参数。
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
      if (Array.isArray(ids)) tiers[key === 'flashLite' ? 'flash_lite' : key] = ids.map(cleanId).filter(Boolean).slice(0, 8);
    }
    return { defaultId: cleanId(models.defaultModelId), tiers,
      localList: /^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/v1\/models\?format=antigravity$/.test(models.listSource) };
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

let cached, pending;
export async function refreshGatewayCatalog() {
  const state = readGateway();
  if (!state?.localList) return;
  const key = JSON.stringify(state);
  if (pending?.key === key) return pending.promise;
  const exe = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'magpie', 'magpie.com') : 'magpie';
  const invoke = async args => (await run(exe, args, { timeout: 12000, windowsHide: true, maxBuffer: 512 * 1024, cwd: homedir() })).stdout;
  const promise = (async () => {
    try {
      const [agent, directory] = await Promise.all([invoke(['antigravity']), invoke(['models', 'antigravity'])]);
      if (!/^\s*Antigravity\s+magpie\//m.test(agent)) throw new Error('未连接 Magpie');
      const models = parseMagpieModels(directory);
      if (!models.length) throw new Error('无可用目录');
      if (pending?.key === key) cached = { key, models, fetchedAt: Date.now(), source: 'magpie' };
    } catch {
      if (pending?.key === key) {
        const prior = cached?.key === key ? cached : { key, source: 'gateway', fetchedAt: 0, models: [] };
        cached = { ...prior, failedAt: Date.now() };
      }
    } finally { if (pending?.key === key) pending = null; }
  })();
  pending = { key, promise };
  return promise;
}

export function gatewayCatalog(state) {
  const hit = cached?.key === JSON.stringify(state) ? cached : null;
  if (state.localList && (!hit || (hit.failedAt ? Date.now() - hit.failedAt > 10000 : Date.now() - hit.fetchedAt > 60000))) void refreshGatewayCatalog();
  const models = gatewayTiers.map(id => ({ id, label: `${id} · ${state.tiers[id]?.join(' / ') || (id === 'inherit' ? '继承主会话' : '宿主分配')}`, efforts: ['host'] }));
  return { models, effortLabels: { host: '由宿主决定' }, source: hit?.source || 'gateway', fetchedAt: hit?.fetchedAt || 0,
    gateway: { ...state, available: hit?.models || [], stale: Boolean(hit?.failedAt && hit.models.length), failed: Boolean(hit?.failedAt) } };
}

export function sanitizeGatewayRouting(raw = {}) {
  const tier = (v, fallback) => gatewayTiers.includes(v) ? v : fallback;
  const roles = {};
  for (const role of ['l1Core', 'codeReviewer', 'lightReviewer', 'visualReviewer', 'l2Worker', 'fixer', 'monitor']) {
    roles[role] = tier(raw?.roles?.[role], ['l1Core', 'codeReviewer', 'fixer'].includes(role) ? 'pro' : 'flash');
  }
  return { roles, researchSubagentModel: tier(raw?.researchSubagentModel, 'flash'), workflowModel: tier(raw?.workflowModel, '') };
}

// 只把本次读取的宿主映射绑定在运行时角色对象上，不接纳配置导入的回执映射。
const roleGateways = new WeakMap();
export function gatewayForRoles(roles) { return roleGateways.get(roles); }
export function projectRouting(settings) {
  const state = readGateway();
  if (!state) return settings;
  const qg = settings.modules.quotaGuard;
  qg.nativeRouting = qg.modelRouting;
  qg.modelRouting = { ...qg.modelRouting, ...sanitizeGatewayRouting(qg.gatewayRouting), gateway: true };
  roleGateways.set(qg.modelRouting.roles, state);
  return settings;
}
