// 只从宿主配置读取派工绑定。目录、导入配置和供应商声明都不能授予执行权限。
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanId, localCatalogUrl, parseModelList } from './gateway-catalog.mjs';
import { readModelIdentity, sourceDigest } from './model-account.mjs';
import { resolvePluginDataDir } from './model-catalog-cache.mjs';

export const gatewayTiers = ['pro', 'flash', 'flash_lite', 'inherit'];
export const unboundGateway = '未绑定';
const adminRoot = process.platform === 'win32' ? process.env.ProgramData || 'C:/ProgramData'
  : process.platform === 'darwin' ? '/Library/Application Support' : '/etc';

function config(file) {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1048576) return {};
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch { return {}; }
}

export function readModelSource({ dataDir, home = homedir(), adminFile = join(adminRoot, 'Antigravity', 'admin_settings.json') } = {}) {
  const { account, firstAccount } = readModelIdentity(resolvePluginDataDir({ dataDir }));
  const admin = config(adminFile);
  const managed = admin.gateway != null || admin.models != null;
  const { gateway, models = {} } = managed ? admin : config(join(home, '.antigravity', 'settings.json'));
  if (gateway?.enabled !== true) return { sourceId: `native-${account || 'unknown'}`, account, firstAccount, managed };
  const tiers = {};
  for (const key of ['flash', 'flashLite', 'pro']) {
    const ids = models?.tiers?.[key];
    if (Array.isArray(ids)) {
      // 不能过滤掉坏候选后把有歧义的档位误判为唯一绑定。
      tiers[key === 'flashLite' ? 'flash_lite' : key] = ids.every(cleanId) ? [...new Set(ids)] : [];
    }
  }
  const endpoint = gateway.url || models?.listSource || 'local';
  const gatewayId = key => `gateway-${sourceDigest([managed, endpoint, key])}`;
  return { sourceId: gatewayId(account), anonymousId: gatewayId(''), firstSourceId: gatewayId(firstAccount),
    account, firstAccount, managed, tiers, defaultId: cleanId(models?.defaultModelId),
    inline: Array.isArray(models?.list) ? parseModelList(models.list) : null,
    localList: localCatalogUrl(models || {}) };
}

function uniqueTarget(state, tier) {
  const ids = state.tiers[tier];
  return ids?.length === 1 ? ids[0] : '';
}

export function gatewaySelection(raw, state) {
  const choice = (value, fallback) => {
    const id = value ?? fallback;
    if (gatewayTiers.includes(id)) return uniqueTarget(state, id);
    return cleanId(id);
  };
  const roles = {};
  for (const role of ['l1Core', 'codeReviewer', 'lightReviewer', 'visualReviewer', 'l2Worker', 'fixer', 'monitor', 'desktopGui']) {
    roles[role] = choice(raw?.roles?.[role], ['l1Core', 'codeReviewer', 'fixer'].includes(role) ? 'pro' : 'flash');
  }
  const researchSubagentModel = choice(raw?.researchSubagentModel, 'flash');
  return { roles, researchSubagentModel, workflowModel: choice(raw?.workflowModel, researchSubagentModel) };
}

// 具体选择按源保存；工具档位只在当前运行时对象中存在。
const roleGateways = new WeakMap();
export function gatewayForRoles(roles) { return roleGateways.get(roles); }
export function projectRouting(settings, state) {
  if (!state.tiers) return settings;
  const qg = settings.modules.quotaGuard;
  const profiles = qg.routingProfiles || {};
  const selection = gatewaySelection(profiles[state.sourceId] ?? profiles.gateway, state);
  qg.routingSelection = selection;
  const resolve = id => id && gatewayTiers.find(tier => uniqueTarget(state, tier) === id) || unboundGateway;
  const roles = Object.fromEntries(Object.entries(selection.roles).map(([key, id]) => [key, resolve(id)]));
  qg.modelRouting = { ...qg.modelRouting, gateway: true, roles,
    researchSubagentModel: resolve(selection.researchSubagentModel), workflowModel: resolve(selection.workflowModel) };
  roleGateways.set(roles, state);
  return settings;
}
