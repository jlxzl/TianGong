/**
 * 天工（TianGong）MCP App 前端逻辑
 * - 使用 @modelcontextprotocol/ext-apps SDK 与宿主通信
 * - 编辑即通过 app-only 工具原子持久化（不依赖 ui/resource-teardown）
 * - 严格遵守 CSP：无内联脚本事件、全部 DOM 文本通过 textContent 写入防 XSS
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';

// [TEMP-PERF-DIAG] 临时首开白屏耗时诊断采集，定位完成后删除
const PERF_DIAG: Record<string, any> = {
  tScriptStart: Date.now(),
  perfTimeOrigin: Math.round(typeof performance !== 'undefined' && performance.timeOrigin ? performance.timeOrigin : 0),
  perfNowAtScriptStart: Math.round(typeof performance !== 'undefined' ? performance.now() : 0),
  origin: typeof window !== 'undefined' ? String(window.origin) : '',
  href: typeof window !== 'undefined' ? String(window.location?.href || '').slice(0, 200) : '',
  referrer: typeof document !== 'undefined' ? String(document.referrer || '').slice(0, 200) : '',
  readyStateAtScriptStart: typeof document !== 'undefined' ? document.readyState : '',
  tFirstRaf: 0,
  tConnectStart: 0,
  tConnectDone: 0,
  tFirstToolResult: 0,
  tFirstHydrated: 0,
  refreshTriggeredInBoot: false
};
if (typeof requestAnimationFrame === 'function') {
  requestAnimationFrame(() => {
    if (!PERF_DIAG.tFirstRaf) PERF_DIAG.tFirstRaf = Date.now();
  });
}

interface ModelCatalogItem {
  id: string;
  label: string;
  efforts: string[];
}

interface QuotaBucket {
  remainingPct: number;
  resetTimeMs: number;
  ageMinutes: number | null;
  fresh: boolean;
}

interface QuotaSnapshot {
  available: boolean;
  fiveHour: QuotaBucket | null;
  weekly: QuotaBucket | null;
}

interface EventRecord {
  id: string;
  ts: number;
  iso: string;
  event: string;
  rule: string;
  action: string;
  conversationId: string;
  target: string;
  reason: string;
  estimatedSavedUsd: number;
}

interface RoleDef {
  key: 'l1Core' | 'codeReviewer' | 'visualReviewer' | 'l2Worker' | 'fixer' | 'monitor';
  title: string;
  hint: string;
}

const ROLE_DEFS: RoleDef[] = [
  { key: 'l1Core', title: 'L1 攻坚', hint: '复杂架构/无契约难点' },
  { key: 'codeReviewer', title: '代码审查员', hint: '只读综合代码审查' },
  { key: 'visualReviewer', title: '视觉审查员', hint: '截图与控制台审查' },
  { key: 'l2Worker', title: 'L2 实施', hint: '契约冻结后的并行切片' },
  { key: 'fixer', title: '修复员（Fixer）', hint: '审改闭环热缓存修复' },
  { key: 'monitor', title: '看门狗（monitor）', hint: '定时巡检防死锁（硬锁定）' }
];

declare const __TIANGONG_VERSION__: string | undefined;
const APP_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.4.1';

const RULE_LABELS: Record<string, string> = {
  block_3p_model_switch: '禁切 3P 池',
  block_3p_swarm_add: '禁建 3P Worker',
  block_duplicate_same_model_switch: '防同模型二次清缓存',
  block_large_ctx_model_switch: '禁大上下文原地切模型',
  quota_swarm_block_add: 'Swarm 低配额禁新派工',
  quota_subagent_block_invoke: '子代理低配额禁新派',
  quota_workflow_block_run: '工作流低配额禁启动',
  enforce_monitor_model: '锁定 monitor 模型',
  autofill_swarm_model: '按角色名补填模型',
  require_explicit_swarm_model: '强制显式声明模型',
  enforce_research_subagent_model: '只读子代理自动降档',
  cold_start_breaker: '首轮冷启动熔断',
  quota_hard_wind_down: '主会话低配额强收尾',
  quota_swarm_soft_freeze: '多代理低配额只收不发',
  quota_child_brake: '子会话低配额紧急刹车',
  quota_child_soft_brake: '子会话低配额预警刹车',
  stop_require_review_loop: '未审查防偷懒门禁',
  auto_update: '后台自动更新'
};

const ACTION_LABELS: Record<string, string> = {
  deny: '拦截',
  force_ask: '确认',
  overwrite: '改写',
  terminate: '熔断',
  inject: '提示',
  continue: '续跑',
  updated: '已热更新',
  failed: '失败',
  'rolled-back': '已回滚'
};

// 检测原生 HTML <input type="checkbox" switch> 支持情况，不支持时启用无障碍自定义样式与 role="switch"
const supportsNativeSwitch = typeof HTMLInputElement !== 'undefined' && 'switch' in HTMLInputElement.prototype;
if (!supportsNativeSwitch) {
  document.documentElement.classList.add('no-native-switch');
  document.querySelectorAll('input[type="checkbox"][switch]').forEach((el) => {
    el.setAttribute('role', 'switch');
  });
}

const app = new App({ name: '天工', version: APP_VERSION }, {});

/**
 * 统一调用 app-only MCP 工具并校验 isError（MCP SDK 在工具抛错时会 resolve({ isError: true })）
 */
async function callAppTool(name: string, args: Record<string, unknown> = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const msg = Array.isArray(res.content)
      ? res.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join(' ')
      : '';
    throw new Error(msg || `工具 ${name} 执行失败`);
  }
  return res;
}

function isNumericInputValid(el: HTMLInputElement): boolean {
  const raw = el.value.trim();
  if (raw === '') return false;
  if (el.validity.badInput || el.validity.rangeUnderflow || el.validity.rangeOverflow) return false;
  return Number.isFinite(Number(raw));
}

let currentSettings: any = null;
let currentCatalog: {
  models: ModelCatalogItem[];
  effortLabels: Record<string, string>;
  researchSubagentModels: Array<{ id: string; label: string }>;
} = {
  models: [],
  effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
  researchSubagentModels: [
    { id: 'flash_lite', label: 'flash_lite' },
    { id: 'flash', label: 'flash' },
    { id: 'pro', label: 'pro' },
    { id: 'inherit', label: 'inherit' }
  ]
};
let currentEvents: EventRecord[] = [];
let currentUpdateState: any = null;
let currentRepositoryUrl = 'https://github.com/jlxzl/TianGong';
let isUpdatingNow = false;
let saveTimer: number | null = null;
let pendingSaveChain: Promise<void> = Promise.resolve();
let stateEpoch = 0;
let isRendering = false;

function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

function setStatus(text: string, isError = false) {
  const el = $('save-status');
  el.textContent = text;
  el.classList.toggle('is-error', isError);
}

function applyThemeContext(ctx: any) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme === 'dark' ? 'dark' : 'light';
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function splitModelId(fullId: string): { baseId: string; effort: string } {
  const m = String(fullId || '').match(/^(.*)-(low|medium|high|xhigh)$/);
  if (m) return { baseId: m[1], effort: m[2] };
  return { baseId: fullId || 'gemini-4-hydrogen', effort: 'high' };
}

function renderQuota(quota: QuotaSnapshot | null) {
  const container = $('quota-badges');
  container.textContent = '';

  if (!quota || !quota.available) {
    const chip = document.createElement('span');
    chip.className = 'quota-chip quota-muted';
    chip.textContent = 'Gemini 额度：未检测到采样（需 agy-powertools 写入 quota-samples.json）';
    container.appendChild(chip);
    return;
  }

  const addBucketChip = (label: string, bucket: QuotaBucket | null, warnAt: number, dangerAt: number) => {
    const chip = document.createElement('span');
    if (!bucket) {
      chip.className = 'quota-chip quota-muted';
      chip.textContent = `${label}：无采样`;
      container.appendChild(chip);
      return;
    }
    let tone = 'quota-ok';
    if (!bucket.fresh) tone = 'quota-muted';
    else if (bucket.remainingPct <= dangerAt) tone = 'quota-danger';
    else if (bucket.remainingPct <= warnAt) tone = 'quota-warn';
    chip.className = `quota-chip ${tone}`;
    const freshText = bucket.fresh
      ? `（${bucket.ageMinutes ?? 0}分钟前）`
      : `（已过期 · ${bucket.ageMinutes ?? '?'}分钟前）`;
    chip.textContent = `${label} 剩余 ${bucket.remainingPct.toFixed(1)}% ${freshText}`;
    container.appendChild(chip);
  };

  const q = currentSettings?.modules?.quotaGuard?.quota;
  addBucketChip('5h 窗口', quota.fiveHour, q?.swarm5hSoftFreezePct ?? 5, q?.singleSession5hWindDownPct ?? 3);
  addBucketChip('周限额', quota.weekly, (q?.weeklyWindDownPct ?? 2) * 2, q?.weeklyWindDownPct ?? 2);
}

function populateEffortOptions(effortSelect: HTMLSelectElement, baseId: string, selectedEffort: string) {
  const model = currentCatalog.models.find((m) => m.id === baseId) || currentCatalog.models[0];
  const efforts = model?.efforts || ['low', 'medium', 'high'];
  effortSelect.textContent = '';
  for (const eff of efforts) {
    const opt = document.createElement('option');
    opt.value = eff;
    opt.textContent = currentCatalog.effortLabels[eff] || eff;
    effortSelect.appendChild(opt);
  }
  const nextEffort = efforts.includes(selectedEffort)
    ? selectedEffort
    : (efforts.includes('high') ? 'high' : efforts[efforts.length - 1]);
  effortSelect.value = nextEffort;
}

function renderRolesList(roles: Record<string, string>) {
  const list = $('roles-list');
  list.textContent = '';

  for (const def of ROLE_DEFS) {
    const item = document.createElement('div');
    item.className = 'role-item';

    const header = document.createElement('div');
    header.className = 'role-header';
    const title = document.createElement('span');
    title.className = 'role-title';
    title.textContent = def.title;
    const code = document.createElement('span');
    code.className = 'role-code';
    code.textContent = def.hint;
    header.append(title, code);

    const selects = document.createElement('div');
    selects.className = 'role-selects';

    const modelId = `role-model-${def.key}`;
    const effortId = `role-effort-${def.key}`;
    const { baseId, effort } = splitModelId(roles[def.key] || '');

    const modelWrap = document.createElement('div');
    modelWrap.className = 'field-col';
    const modelLabel = document.createElement('label');
    modelLabel.htmlFor = modelId;
    modelLabel.textContent = '模型';
    const modelSelect = document.createElement('select');
    modelSelect.id = modelId;
    modelSelect.name = `roles.${def.key}.model`;
    for (const m of currentCatalog.models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      modelSelect.appendChild(opt);
    }
    if (currentCatalog.models.some((m) => m.id === baseId)) {
      modelSelect.value = baseId;
    }
    modelWrap.append(modelLabel, modelSelect);

    const effortWrap = document.createElement('div');
    effortWrap.className = 'field-col';
    const effortLabel = document.createElement('label');
    effortLabel.htmlFor = effortId;
    effortLabel.textContent = '思考强度';
    const effortSelect = document.createElement('select');
    effortSelect.id = effortId;
    effortSelect.name = `roles.${def.key}.effort`;
    populateEffortOptions(effortSelect, modelSelect.value, effort);
    effortWrap.append(effortLabel, effortSelect);

    modelSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      populateEffortOptions(effortSelect, modelSelect.value, effortSelect.value);
      scheduleSave(0);
    });
    effortSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      scheduleSave(0);
    });

    selects.append(modelWrap, effortWrap);
    item.append(header, selects);
    list.appendChild(item);
  }
}

function renderSettings(settings: any) {
  if (!settings) return;
  isRendering = true;
  try {
    currentSettings = settings;
    const qg = settings.modules.quotaGuard;

    ($('global-enabled') as HTMLInputElement).checked = Boolean(settings.enabled);
    ($('qg-enabled') as HTMLInputElement).checked = Boolean(qg.enabled);

    // 视觉上反馈模块启用态（不禁用交互以便随时切换）
    $('settings-form').classList.toggle('is-disabled-area', !settings.enabled || !qg.enabled);

    ($('quota-enabled') as HTMLInputElement).checked = Boolean(qg.quota.enabled);
    ($('block-3p') as HTMLInputElement).checked = Boolean(qg.quota.blockThirdPartyPool);
    ($('single-5h-pct') as HTMLInputElement).value = String(qg.quota.singleSession5hWindDownPct);
    ($('swarm-5h-soft-pct') as HTMLInputElement).value = String(qg.quota.swarm5hSoftFreezePct);
    ($('swarm-5h-hard-pct') as HTMLInputElement).value = String(qg.quota.swarm5hHardWindDownPct);
    ($('weekly-pct') as HTMLInputElement).value = String(qg.quota.weeklyWindDownPct);
    ($('freshness-min') as HTMLInputElement).value = String(qg.quota.freshnessMinutes);

    ($('cold-breaker') as HTMLInputElement).checked = Boolean(qg.cacheProtection.coldStartBreakerEnabled);
    ($('cold-ctx-k') as HTMLInputElement).value = String(Math.round(qg.cacheProtection.coldStartMinCtxTokens / 1000));
    ($('cold-idle-min') as HTMLInputElement).value = String(qg.cacheProtection.coldStartIdleMinutes);
    ($('block-dup-switch') as HTMLInputElement).checked = Boolean(qg.cacheProtection.blockDuplicateSameModelSwitch);
    ($('block-large-switch') as HTMLInputElement).checked = Boolean(qg.cacheProtection.blockLargeCtxModelSwitch);
    ($('large-ctx-k') as HTMLInputElement).value = String(Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000));
    ($('large-ctx-action') as HTMLSelectElement).value = qg.cacheProtection.largeCtxSwitchAction;

    renderRolesList(qg.modelRouting.roles);

    ($('req-explicit-model') as HTMLInputElement).checked = Boolean(qg.modelRouting.requireExplicitSwarmModel);
    ($('autofill-role-model') as HTMLInputElement).checked = Boolean(qg.modelRouting.autoFillModelByRoleName);
    ($('enforce-monitor') as HTMLInputElement).checked = Boolean(qg.modelRouting.enforceMonitorModel);
    ($('enforce-research') as HTMLInputElement).checked = Boolean(qg.modelRouting.enforceResearchSubagentFlash);

    const researchSel = $('research-model') as HTMLSelectElement;
    researchSel.textContent = '';
    for (const optItem of currentCatalog.researchSubagentModels) {
      const opt = document.createElement('option');
      opt.value = optItem.id;
      opt.textContent = optItem.label;
      researchSel.appendChild(opt);
    }
    researchSel.value = qg.modelRouting.researchSubagentModel;

    ($('auto-review-loop') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.autoReviewLoopEnabled);
    ($('auto-monitor') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.autoMonitorEnabled);
    ($('stop-gate') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.stopGateRequireReview);
    ($('max-review-rounds') as HTMLInputElement).value = String(qg.swarmWorkflow.maxReviewRounds);
    ($('escalation-limit') as HTMLInputElement).value = String(qg.swarmWorkflow.escalationRetryLimit);

    const au = settings.autoUpdate || {};
    ($('auto-check-start') as HTMLInputElement).checked = au.autoCheckOnStart !== false;
    ($('auto-install-idle') as HTMLInputElement).checked = au.autoInstallOnIdle !== false;
    const hours = Number(au.checkIntervalHours || 6);
    $('auto-check-hint').textContent = `默认开启。每 ${hours} 小时检查一次 GitHub 新版本。`;
  } finally {
    isRendering = false;
  }
}

function renderUpdateState(updateState: any, fallbackVersion = '') {
  currentUpdateState = updateState || null;
  const ver = updateState?.currentVersion || fallbackVersion || APP_VERSION;
  const verLabel = ver.startsWith('v') ? ver : `v${ver}`;
  $('about-version').textContent = verLabel;
  const headerVer = document.getElementById('header-version');
  if (headerVer) headerVer.textContent = verLabel;

  const btn = $('btn-update-action') as HTMLButtonElement;
  btn.classList.remove('is-current', 'is-available', 'is-error');
  btn.disabled = isUpdatingNow;

  if (isUpdatingNow) {
    btn.textContent = '正在处理…';
    btn.title = '正在与 GitHub Releases 通信或校验安装包';
    return;
  }

  const st = updateState?.status || 'idle';
  if (st === 'available' && updateState?.canInstall) {
    btn.textContent = `↓ 发现 v${updateState.latestVersion} · 立即热更新`;
    btn.classList.add('is-available');
    btn.title = '点击下载并校验 SHA256 后自动热更新';
  } else if (st === 'available') {
    btn.textContent = `发现 v${updateState.latestVersion}（前往查看）`;
    btn.classList.add('is-available');
    btn.title = '该版本未附带自动更新校验包，可前往 GitHub Release 查看';
  } else if (st === 'current' || st === 'completed') {
    btn.textContent = '✓ 已是最新';
    btn.classList.add('is-current');
    const checkedLabel = updateState?.lastCheckedAt
      ? `上次检查：${formatTime(updateState.lastCheckedAt)}（点击重新检查）`
      : '点击立即重新检查更新';
    btn.title = checkedLabel;
  } else if (st === 'no-release') {
    btn.textContent = '✓ 已是最新';
    btn.classList.add('is-current');
    btn.title = 'GitHub 暂无更高版本 Release（点击重新检查）';
  } else if (st === 'rate-limited') {
    btn.textContent = '检查受限 · 稍后重试';
    btn.classList.add('is-error');
    btn.title = 'GitHub API 暂时限流，稍后点击重试';
  } else if (st === 'failed' || st === 'rolled-back') {
    btn.textContent = '检查/更新失败 · 重试';
    btn.classList.add('is-error');
    btn.title = updateState?.error || '点击重试检查更新';
  } else {
    btn.textContent = '检查更新';
    btn.title = '点击立即检查 GitHub 新版本';
  }
}

function syncNumericFieldsFromSettings(settings: any, forceAll = false) {
  const qg = settings?.modules?.quotaGuard;
  if (!qg) return;
  const pairs: Array<[string, number]> = [
    ['single-5h-pct', qg.quota.singleSession5hWindDownPct],
    ['swarm-5h-soft-pct', qg.quota.swarm5hSoftFreezePct],
    ['swarm-5h-hard-pct', qg.quota.swarm5hHardWindDownPct],
    ['weekly-pct', qg.quota.weeklyWindDownPct],
    ['freshness-min', qg.quota.freshnessMinutes],
    ['cold-ctx-k', Math.round(qg.cacheProtection.coldStartMinCtxTokens / 1000)],
    ['cold-idle-min', qg.cacheProtection.coldStartIdleMinutes],
    ['large-ctx-k', Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000)],
    ['max-review-rounds', qg.swarmWorkflow.maxReviewRounds],
    ['escalation-limit', qg.swarmWorkflow.escalationRetryLimit]
  ];
  for (const [id, expected] of pairs) {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) continue;
    if (forceAll || document.activeElement !== el) {
      const text = String(expected);
      if (el.value !== text) el.value = text;
    }
  }
}

function collectPatchFromForm() {
  const curQg = currentSettings?.modules?.quotaGuard;
  const num = (id: string, fallback: number) => {
    const el = $(id) as HTMLInputElement;
    const raw = el.value.trim();
    if (raw === '') return fallback;
    const val = Number(raw);
    return Number.isFinite(val) ? val : fallback;
  };
  const checked = (id: string) => ($(id) as HTMLInputElement).checked;
  const val = (id: string) => ($(id) as HTMLSelectElement).value;

  const roles: Record<string, string> = {};
  for (const def of ROLE_DEFS) {
    const m = (document.getElementById(`role-model-${def.key}`) as HTMLSelectElement | null)?.value;
    const e = (document.getElementById(`role-effort-${def.key}`) as HTMLSelectElement | null)?.value;
    if (m && e) roles[def.key] = `${m}-${e}`;
  }

  return {
    enabled: checked('global-enabled'),
    autoUpdate: {
      autoCheckOnStart: checked('auto-check-start'),
      autoInstallOnIdle: checked('auto-install-idle')
    },
    modules: {
      quotaGuard: {
        enabled: checked('qg-enabled'),
        quota: {
          enabled: checked('quota-enabled'),
          blockThirdPartyPool: checked('block-3p'),
          singleSession5hWindDownPct: num('single-5h-pct', curQg?.quota?.singleSession5hWindDownPct ?? 3),
          swarm5hSoftFreezePct: num('swarm-5h-soft-pct', curQg?.quota?.swarm5hSoftFreezePct ?? 5),
          swarm5hHardWindDownPct: num('swarm-5h-hard-pct', curQg?.quota?.swarm5hHardWindDownPct ?? 3),
          weeklyWindDownPct: num('weekly-pct', curQg?.quota?.weeklyWindDownPct ?? 2),
          freshnessMinutes: num('freshness-min', curQg?.quota?.freshnessMinutes ?? 10)
        },
        cacheProtection: {
          coldStartBreakerEnabled: checked('cold-breaker'),
          coldStartMinCtxTokens: Math.round(
            num('cold-ctx-k', Math.round((curQg?.cacheProtection?.coldStartMinCtxTokens ?? 150000) / 1000)) * 1000
          ),
          coldStartIdleMinutes: num('cold-idle-min', curQg?.cacheProtection?.coldStartIdleMinutes ?? 60),
          blockDuplicateSameModelSwitch: checked('block-dup-switch'),
          blockLargeCtxModelSwitch: checked('block-large-switch'),
          largeCtxSwitchThresholdTokens: Math.round(
            num('large-ctx-k', Math.round((curQg?.cacheProtection?.largeCtxSwitchThresholdTokens ?? 150000) / 1000)) * 1000
          ),
          largeCtxSwitchAction: val('large-ctx-action')
        },
        modelRouting: {
          requireExplicitSwarmModel: checked('req-explicit-model'),
          autoFillModelByRoleName: checked('autofill-role-model'),
          enforceMonitorModel: checked('enforce-monitor'),
          enforceResearchSubagentFlash: checked('enforce-research'),
          researchSubagentModel: val('research-model'),
          roles
        },
        swarmWorkflow: {
          autoReviewLoopEnabled: checked('auto-review-loop'),
          autoMonitorEnabled: checked('auto-monitor'),
          stopGateRequireReview: checked('stop-gate'),
          maxReviewRounds: num('max-review-rounds', curQg?.swarmWorkflow?.maxReviewRounds ?? 3),
          escalationRetryLimit: num('escalation-limit', curQg?.swarmWorkflow?.escalationRetryLimit ?? 2)
        }
      }
    }
  };
}

function cancelPendingSaveTimer() {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
}

function scheduleSave(delayMs = 250, forceSyncAfterSave = false) {
  if (isRendering || !currentSettings) return;
  cancelPendingSaveTimer();
  const capturedEpoch = stateEpoch;
  setStatus('正在保存…');
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    if (capturedEpoch !== stateEpoch) return;
    const patch = collectPatchFromForm();
    pendingSaveChain = pendingSaveChain.then(async () => {
      if (capturedEpoch !== stateEpoch) return;
      try {
        const res = await callAppTool('tg_save_settings', { patch });
        if (capturedEpoch !== stateEpoch) return;
        const sc = res?.structuredContent as any;
        if (!sc?.settings) {
          throw new Error('服务端未返回已保存的配置');
        }
        currentSettings = sc.settings;
        $('settings-form').classList.toggle(
          'is-disabled-area',
          !sc.settings.enabled || !sc.settings.modules.quotaGuard.enabled
        );
        syncNumericFieldsFromSettings(sc.settings, forceSyncAfterSave);
        if (sc.quota) renderQuota(sc.quota);
        if (sc.updateState) renderUpdateState(sc.updateState);
        const timeText = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        setStatus(`已保存 ${timeText}`);
      } catch (err: any) {
        if (capturedEpoch === stateEpoch) {
          setStatus(`保存失败：${err?.message || '请重试'}`, true);
        }
      }
    });
  }, delayMs);
}

function formatTime(ts: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function renderEvents() {
  const eventFilter = ($('filter-event') as HTMLSelectElement).value;
  const actionFilter = ($('filter-action') as HTMLSelectElement).value;

  const filtered = currentEvents.filter((item) => {
    if (eventFilter && item.event !== eventFilter) return false;
    if (actionFilter && item.action !== actionFilter) return false;
    return true;
  });

  $('events-count-badge').textContent = String(currentEvents.length);
  const savedSum = filtered.reduce((acc, item) => acc + (Number(item.estimatedSavedUsd) || 0), 0);
  $('events-summary').textContent = `共 ${filtered.length} 条 · 估算节省 $${savedSum.toFixed(2)}`;

  const tbody = $('events-tbody');
  tbody.textContent = '';

  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = currentEvents.length === 0 ? '暂无拦截或守护记录' : '当前筛选条件下无匹配记录';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of filtered) {
    const tr = document.createElement('tr');

    const thTime = document.createElement('th');
    thTime.scope = 'row';
    thTime.textContent = formatTime(item.ts);

    const tdEvent = document.createElement('td');
    tdEvent.textContent = item.event;

    const tdRule = document.createElement('td');
    const tag = document.createElement('span');
    tag.className = `action-tag act-${item.action}`;
    tag.textContent = ACTION_LABELS[item.action] || item.action;
    const ruleText = document.createTextNode(RULE_LABELS[item.rule] || item.rule);
    tdRule.append(tag, ruleText);

    const tdTarget = document.createElement('td');
    const shortConv = item.conversationId ? item.conversationId.slice(0, 8) : '';
    tdTarget.textContent = item.target
      ? (shortConv ? `${item.target} (${shortConv})` : item.target)
      : (shortConv || '-');

    const tdReason = document.createElement('td');
    tdReason.textContent = item.reason || '-';

    const tdSaved = document.createElement('td');
    tdSaved.textContent = item.estimatedSavedUsd > 0 ? `$${item.estimatedSavedUsd.toFixed(2)}` : '-';

    tr.append(thTime, tdEvent, tdRule, tdTarget, tdReason, tdSaved);
    tbody.appendChild(tr);
  }
}

function hydrateState(sc: any) {
  if (!sc) return;
  if (typeof sc.repositoryUrl === 'string' && sc.repositoryUrl) {
    currentRepositoryUrl = sc.repositoryUrl;
  }
  if (sc.catalog) currentCatalog = sc.catalog;
  if (sc.settings) renderSettings(sc.settings);
  if (sc.quota !== undefined) renderQuota(sc.quota);
  if (sc.updateState || sc.version) {
    renderUpdateState(sc.updateState, sc.version);
  }
  if (Array.isArray(sc.events)) {
    currentEvents = sc.events;
    renderEvents();
  }
  if (sc.initialTab === 'events') {
    selectTab('events');
  }
  if (!PERF_DIAG.tFirstHydrated && sc.settings) {
    PERF_DIAG.tFirstHydrated = Date.now();
  }
}

async function refreshAll() {
  cancelPendingSaveTimer();
  setStatus('正在刷新…');
  const next = pendingSaveChain.then(async () => {
    try {
      const res = await callAppTool('tg_get_state', {});
      hydrateState(res?.structuredContent);
      setStatus('已同步最新状态');
    } catch (err: any) {
      setStatus(`刷新失败：${err?.message || '连接异常'}`, true);
    }
  });
  pendingSaveChain = next;
  await next;
}

// 页签切换（同步 aria-selected、focusgroupstart、hidden="until-found" 与 beforematch）
const tabButtons = [
  { id: 'quota-guard', btn: $('tab-quota-guard'), panel: $('panel-quota-guard') },
  { id: 'events', btn: $('tab-events'), panel: $('panel-events') }
];

function selectTab(targetId: string) {
  for (const t of tabButtons) {
    const active = t.id === targetId;
    t.btn.setAttribute('aria-selected', String(active));
    t.btn.toggleAttribute('focusgroupstart', active);
    if (active) {
      t.panel.removeAttribute('hidden');
      t.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else {
      t.panel.setAttribute('hidden', 'until-found');
    }
  }
}

for (let i = 0; i < tabButtons.length; i++) {
  const item = tabButtons[i];
  item.btn.addEventListener('click', () => selectTab(item.id));
  item.btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      let nextIdx = i;
      if (e.key === 'ArrowRight') nextIdx = (i + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      selectTab(tabButtons[nextIdx].id);
      tabButtons[nextIdx].btn.focus();
    }
  });
  item.panel.addEventListener('beforematch', () => selectTab(item.id));
}

// 原生 <dialog> 确认弹窗（带重入防护与 close 事件兜底）
function confirmAction(title: string, message: string): Promise<boolean> {
  const dlg = $('confirm-dialog') as HTMLDialogElement;
  if (dlg.open) dlg.close();
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onCancel = () => finish(false);
    const onOk = () => finish(true);
    const onClose = () => finish(false);
    const cleanup = () => {
      $('confirm-cancel').removeEventListener('click', onCancel);
      $('confirm-ok').removeEventListener('click', onOk);
      dlg.removeEventListener('cancel', onClose);
      dlg.removeEventListener('close', onClose);
    };
    $('confirm-cancel').addEventListener('click', onCancel);
    $('confirm-ok').addEventListener('click', onOk);
    dlg.addEventListener('cancel', onClose);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

// 绑定表单与工具栏事件
$('global-enabled').addEventListener('change', () => scheduleSave(0));
$('qg-enabled').addEventListener('change', () => scheduleSave(0));
$('settings-form').addEventListener('change', (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (target instanceof HTMLInputElement && target.type === 'number') {
    if (!isNumericInputValid(target)) {
      syncNumericFieldsFromSettings(currentSettings, true);
      return;
    }
    scheduleSave(0, true);
  } else {
    scheduleSave(0);
  }
});
$('settings-form').addEventListener('input', (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (target instanceof HTMLInputElement && target.type === 'number') {
    // 退格清空或越界非法输入态暂不自动落盘（忽略 stepMismatch，允许任意合法自定义整数/小数）
    if (!isNumericInputValid(target)) return;
    scheduleSave(450, false);
  }
});
$('settings-form').addEventListener('focusout', (e) => {
  const target = e.target as HTMLElement | null;
  if (target instanceof HTMLInputElement && target.type === 'number') {
    if (!isNumericInputValid(target)) {
      syncNumericFieldsFromSettings(currentSettings, true);
    }
  }
});

$('filter-event').addEventListener('change', renderEvents);
$('filter-action').addEventListener('change', renderEvents);
$('btn-refresh').addEventListener('click', () => { void refreshAll(); });

$('btn-reset-defaults').addEventListener('click', async () => {
  const ok = await confirmAction('恢复默认配置', '确定将天工全部额度守卫阈值、角色模型与审改开关恢复为推荐默认值吗？');
  if (!ok) return;
  // 取消未触发防抖并递增代次，串联至保存队列末尾彻底消除竞态覆盖
  cancelPendingSaveTimer();
  stateEpoch += 1;
  const resetEpoch = stateEpoch;
  setStatus('正在恢复默认…');
  pendingSaveChain = pendingSaveChain.then(async () => {
    if (resetEpoch !== stateEpoch) return;
    try {
      const res = await callAppTool('tg_reset_settings', {});
      if (resetEpoch !== stateEpoch) return;
      const sc = res?.structuredContent as any;
      if (!sc?.settings) throw new Error('服务端未返回重置后的配置');
      renderSettings(sc.settings);
      if (sc.quota) renderQuota(sc.quota);
      if (sc.updateState) renderUpdateState(sc.updateState);
      setStatus('已恢复默认配置');
    } catch (err: any) {
      if (resetEpoch === stateEpoch) {
        setStatus(`恢复失败：${err?.message || '请重试'}`, true);
      }
    }
  });
});

$('btn-clear-events').addEventListener('click', async () => {
  const ok = await confirmAction('清空拦截日志', '确定清空全部历史拦截与守护记录吗？此操作不可撤销。');
  if (!ok) return;
  try {
    const res = await callAppTool('tg_clear_events', {});
    const sc = res?.structuredContent as any;
    if (sc?.cleared !== true) {
      throw new Error('日志清空未成功');
    }
    currentEvents = Array.isArray(sc.events) ? sc.events : [];
    renderEvents();
    setStatus('已清空拦截日志');
  } catch (err: any) {
    setStatus(`清空失败：${err?.message || '请重试'}`, true);
  }
});

$('btn-open-repo').addEventListener('click', async () => {
  const caps = app.getHostCapabilities();
  if (caps?.openLinks) {
    try {
      await app.openLink({ url: currentRepositoryUrl });
      return;
    } catch {
      // 忽略打开失败并降级提示
    }
  }
  setStatus(`仓库地址：${currentRepositoryUrl}`);
});

$('btn-update-action').addEventListener('click', async () => {
  if (isUpdatingNow) return;
  if (currentUpdateState?.status === 'available' && !currentUpdateState?.canInstall && currentUpdateState?.releaseUrl) {
    const caps = app.getHostCapabilities();
    if (caps?.openLinks) {
      try {
        await app.openLink({ url: currentUpdateState.releaseUrl });
        return;
      } catch { /* fallback to recheck */ }
    }
  }
  const isReadyToInstall = currentUpdateState?.status === 'available' && currentUpdateState?.canInstall;

  if (isReadyToInstall) {
    const targetVer = currentUpdateState.latestVersion;
    const ok = await confirmAction(
      `立即热更新至 v${targetVer}`,
      `将从 GitHub Release 下载 v${targetVer} 安装包，完成 SHA256 完整性校验后覆盖插件目录（已保存的设置与日志不受影响；Hook 与面板即时生效，MCP 后端若未自动重载可在 MCP 设置页手动刷新）。`
    );
    if (!ok) return;

    isUpdatingNow = true;
    renderUpdateState(currentUpdateState);
    setStatus(`正在校验并热更新至 v${targetVer}…`);
    try {
      const res = await callAppTool('tg_apply_update', {});
      const sc = res?.structuredContent as any;
      isUpdatingNow = false;
      if (sc?.updateState) renderUpdateState(sc.updateState, sc.toVersion);
      if (sc?.updated) {
        if (sc.restarted || sc.restartScheduled) {
          setStatus(`已热更新至 v${sc.toVersion}，MCP 服务正在自动刷新`);
        } else {
          setStatus(`已更新至 v${sc.toVersion}（Hook 与面板已生效，请在 MCP 设置页刷新以重载后端）`);
        }
      } else {
        setStatus(sc?.error || '当前已是最新版本', Boolean(sc?.error));
      }
    } catch (err: any) {
      isUpdatingNow = false;
      renderUpdateState(currentUpdateState);
      setStatus(`热更新失败：${err?.message || '请稍后重试'}`, true);
    }
    return;
  }

  isUpdatingNow = true;
  renderUpdateState(currentUpdateState);
  setStatus('正在检查 GitHub 新版本…');
  try {
    const res = await callAppTool('tg_check_update', {});
    const sc = res?.structuredContent as any;
    isUpdatingNow = false;
    if (sc?.updateState) renderUpdateState(sc.updateState);
    const st = sc?.updateState?.status;
    if (st === 'available') {
      setStatus(`发现新版本 v${sc.updateState.latestVersion}`);
    } else if (st === 'current' || st === 'no-release') {
      setStatus('当前已是最新版本');
    } else if (st === 'rate-limited') {
      setStatus('GitHub API 暂时限流，请稍后再试', true);
    } else if (sc?.updateState?.error) {
      setStatus(`检查失败：${sc.updateState.error}`, true);
    } else {
      setStatus('检查完成');
    }
  } catch (err: any) {
    isUpdatingNow = false;
    renderUpdateState(currentUpdateState);
    setStatus(`检查失败：${err?.message || '请稍后重试'}`, true);
  }
});

function collectNavSummary() {
  try {
    const entries = performance.getEntriesByType?.('navigation') || [];
    const nav = entries[0] as PerformanceNavigationTiming | undefined;
    if (!nav) return null;
    return {
      type: nav.type,
      dnsMs: Math.round(nav.domainLookupEnd - nav.domainLookupStart),
      tcpMs: Math.round(nav.connectEnd - nav.connectStart),
      tlsMs: nav.secureConnectionStart > 0 ? Math.round(nav.connectEnd - nav.secureConnectionStart) : 0,
      ttfbMs: Math.round(nav.responseStart - nav.requestStart),
      responseMs: Math.round(nav.responseEnd - nav.responseStart),
      domInteractiveMs: Math.round(nav.domInteractive),
      domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
      loadEventEndMs: Math.round(nav.loadEventEnd),
      durationMs: Math.round(nav.duration),
      resourceCount: (performance.getEntriesByType?.('resource') || []).length
    };
  } catch {
    return null;
  }
}

function sendPerfDiagBeacon(stage: string) {
  try {
    const ctx = app.getHostContext?.() as any;
    const payload = {
      ...PERF_DIAG,
      beaconOnly: true,
      stage,
      tBeaconSent: Date.now(),
      connectDurationMs: PERF_DIAG.tConnectDone && PERF_DIAG.tConnectStart
        ? PERF_DIAG.tConnectDone - PERF_DIAG.tConnectStart
        : null,
      hostInfo: app.getHostVersion?.() || null,
      hostContextSummary: ctx
        ? {
            theme: ctx.theme || null,
            displayMode: ctx.displayMode || null,
            platform: ctx.platform || null,
            containerDimensions: ctx.containerDimensions || null
          }
        : null,
      nav: collectNavSummary()
    };
    void callAppTool('tg_get_state', { diag: payload }).catch(() => {});
  } catch {
    // 诊断上报失败静默忽略
  }
}

// 先注册 SDK 回调再 connect（避免漏接初始化通知）
app.ontoolresult = (result) => {
  if (!PERF_DIAG.tFirstToolResult) PERF_DIAG.tFirstToolResult = Date.now();
  hydrateState(result?.structuredContent);
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function boot() {
  try {
    PERF_DIAG.tConnectStart = Date.now();
    await app.connect();
    PERF_DIAG.tConnectDone = Date.now();
    applyThemeContext(app.getHostContext());
    sendPerfDiagBeacon('connected');

    // 若通过 sidebar/aux_pane 入口尚未收到 ontoolresult，主动拉取一次完整状态
    if (!currentSettings) {
      PERF_DIAG.refreshTriggeredInBoot = true;
      await refreshAll();
    }
    window.setTimeout(() => sendPerfDiagBeacon('settled'), 600);
  } catch (err: any) {
    setStatus(`初始化连接失败：${err?.message || '未知错误'}`, true);
  }
}

void boot();
