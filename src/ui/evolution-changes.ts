/** 收件箱逐项审批与维护。审批绑定服务端预览，撤销、排队和立即执行分别调用专用接口。 */
import type { EvolutionInboxItem, EvolutionTargetKind, InsightsHostCaller } from './insights-types';
import { REVIEW_GATE, isReport } from './evolution-review-view';
import {
  createButton, createEl, errorMessage, formatDateTime, TIER_LABELS, type ChoiceDialogController
} from './evolution-common';
import {
  guardProof, guardSummary, GUARD_MODES, GUARD_SCOPE, type GuardEvidence, type GuardSpec
} from './memory-constraints';

export const INDIVIDUAL_CHANGES = new Set<EvolutionTargetKind>(['rule_patch', 'tier_change', 'tiangong_calibration']);

const PATCH_TARGETS: Record<string, string> = {
  global: '天工全局规则', project: '项目专用规则', project_suggestion: '手写项目规则建议',
  host: '宿主规则建议', plugin: '插件开发待办'
};
const PATCH_STATUS: Record<string, string> = {
  rollback_queued: '升档未提交，已写入的规则等待回退',
  queued: '已批准，写入排队中', undo_queued: '撤销排队中，原规则仍在使用',
  applied: '已写入', exported: '已导出开发待办', suggested: '已记录建议，未改文件',
  conflict: '写入有冲突', undo_conflict: '撤销有冲突', undone: '已撤销', cancelled: '已取消写入'
};
const PATCH_REASON: Record<string, string> = {
  recovery_required: '请核对原件后恢复', rolled_back: '已安全回退原件',
  warm: '仍有热缓存', running: '会话运行中', read_failed: '无法确认缓存状态',
  prepared: '准备写入', recovered: '已核对并恢复', cancelled: '已取消排队',
  memory_changed: '关联记忆已变化', file_changed: '文件已变化', plan_changed: '审批记录异常'
};
const CACHE_NOTE = '写入和撤销默认等到没有运行中的会话及热缓存时执行。立即执行会跳过等待，可能导致活跃会话下一轮重建提示缓存。';

interface Patch {
  seq: number;
  proposalId: number;
  target: string;
  path: string;
  outputPath: string;
  notice: string;
  diff: string;
  approvalHash: string;
  requiresProjectConfirmation: boolean;
  pluginVersion?: string;
  currentPluginVersion?: string;
  versionOutdated?: boolean;
  pluginUpgradeNotice?: string;
  memoryId?: number;
  fromTier?: string;
  status: string;
  reason: string;
  updatedMs: number;
  history?: Array<{ ts: number; status: string; reason: string; immediate: number }>;
}

interface ReminderPreview {
  patterns: string[];
  available: boolean;
  partial?: boolean;
  global?: boolean;
  sampled?: number;
  sessions?: number;
  counts?: { hits: number; sessions: number }[];
}

export function reminderLines(result: ReminderPreview) {
  const summary = result.available
    ? `近 7 天${result.global ? '所有项目' : '本项目'}的 AG 命令索引抽样，共 ${result.sampled} 条，${result.sessions} 个会话。${result.partial ? '仅完成部分回放。' : ''}`
    : '未取得适用的历史索引，无法估计命中范围。';
  return [summary, '索引含批量工具，脱敏或截断可能漏计。匹配次数不等于拦截次数。首次命中可能暂停执行，请检查是否会误拦。',
    ...result.patterns.map((pattern, i) => {
      const stat = result.counts?.[i];
      return stat ? `${pattern} · 匹配 ${stat.hits} 次，涉及 ${stat.sessions} 个会话` : pattern;
    })];
}

interface TierPreview {
  reminderPreview?: ReminderPreview;
  memoryId: number;
  title: string;
  guidance: string;
  scope: string;
  workspaceHash: string;
  fromTier: string;
  toTier: string;
  reason: string;
  guard?: GuardSpec;
  previousMode?: GuardSpec['mode'];
  previousPatterns?: string[];
  calibration: GuardEvidence | null;
}
interface Calibration {
  id: number;
  ts: number;
  settingPath: string;
  before: boolean | number;
  after: boolean | number;
  undoneMs: number | null;
}

interface ReviewDeps {
  callHost: InsightsHostCaller;
  dialog: ChoiceDialogController;
  confirmProject: (title: string, message: string, path: string) => Promise<boolean>;
  feedback: (text: string, isError?: boolean) => void;
  refresh: () => Promise<void>;
  disposed: () => boolean;
}

function patchStatus(p: Pick<Patch, 'status' | 'reason'>) {
  const reason = p.reason ? ` · ${PATCH_REASON[p.reason] || p.reason}` : '';
  return (PATCH_STATUS[p.status] || p.status || '请刷新核对规则记录') + reason;
}

function settingText(path: string, before: unknown, after: unknown) {
  const value = (v: unknown) => v === true ? '开启（true）' : v === false ? '关闭（false）' : String(v);
  return `${path} · ${value(before)} → ${value(after)}`;
}

export function changeDescription(item: EvolutionInboxItem) {
  const draft = item.draftPayload || {};
  if (item.targetKind === 'rule_patch') {
    return `${PATCH_TARGETS[String(draft.target)] || '规则补丁'}${draft.memoryId ? ` · 记忆 #${draft.memoryId} → T4` : ''}`;
  }
  if (item.targetKind === 'tier_change') {
    const guard = draft.guard as GuardSpec | undefined;
    return `记忆 #${draft.memoryId} · ${draft.fromTier || '当前档位'} → ${draft.toTier}` +
      (Array.isArray(guard?.patterns) ? ` · ${guardSummary(guard)}` : '');
  }
  if (!draft.settingPath || draft.currentValue === undefined || draft.suggestedValue === undefined) {
    return '旧校准建议缺少设置项或新旧值，无法直接应用。';
  }
  const setting = settingText(String(draft.settingPath), draft.currentValue, draft.suggestedValue);
  return `本机全局设置 · ${setting}${item.status === 'pending' ? ' · 批准即应用，可单独撤销' : ''}`;
}

function tierLines(p: TierPreview, workspace: string) {
  const lines = [
    `记忆 #${p.memoryId}「${p.title}」 · ${p.scope === 'global' ? '全局，跨项目' : '仅限项目 ' + (workspace || p.workspaceHash)}`,
    `${TIER_LABELS[p.fromTier]} → ${TIER_LABELS[p.toTier]}`, p.guidance, p.reason
  ];
  if (p.previousMode && p.previousPatterns) {
    lines.push(`原守卫 · ${guardSummary({ mode: p.previousMode, patterns: p.previousPatterns })}`);
    lines.push(p.guard ? '批准后替换原守卫并重置已有的命令排除记录。' : '批准后停止该守卫的命令拦截。');
  }
  if (p.reminderPreview) lines.push(...reminderLines(p.reminderPreview));
  if (p.toTier === 'T3') {
    if (!p.guard || !p.calibration?.total || p.calibration[p.guard.mode] !== true) {
      throw new Error('守卫未通过本版回放，警告误拦率须 ≤ 1%，严格模式须零误拦。');
    }
    lines.push(`新守卫 · ${guardSummary(p.guard)}`, GUARD_SCOPE, GUARD_MODES, guardProof(p.calibration));
  }
  return lines;
}

export function createChangeReview(deps: ReviewDeps) {
  const { callHost, dialog } = deps;
  const root = createEl('div', 'evo-changes');
  const rules = createEl('details', 'evo-evidence-details');
  const settings = createEl('details', 'evo-evidence-details');
  rules.id = 'evo-rule-patches';
  settings.id = 'evo-calibrations';
  root.append(rules, settings);
  let seq = 0;
  let ruleMemoryId: number | undefined;
  let busy = false;

  // 以最终状态为准。补丁可能已获批准，随后落盘遇到冲突或重新转热。
  async function run(task: () => Promise<string | null>, feedback = deps.feedback) {
    if (deps.disposed()) return;
    if (busy || dialog.isOpen()) {
      feedback('上一项操作仍在处理中，请稍后再试。', true);
      return;
    }
    busy = true;
    try {
      const message = await task();
      if (message && !deps.disposed()) {
        feedback(message);
        await deps.refresh();
      }
    } catch (err) {
      if (!deps.disposed()) {
        feedback(errorMessage(err, '操作未完成，请刷新核对最新记录'), true);
        await deps.refresh();
      }
    } finally {
      busy = false;
    }
  }

  async function confirmPatch(p: Patch, action: 'approve' | 'now' | 'undo' | 'cancel', reviewGate = '') {
    const cancel = action === 'cancel';
    const rollback = p.status === 'rollback_queued';
    const undo = action === 'undo' || p.status === 'undo_queued' || rollback;
    const managed = p.target === 'project' || p.target === 'global';
    const project = p.target === 'project' || p.requiresProjectConfirmation;
    const verb = rollback ? '立即回退规则' : cancel ? (undo ? '取消撤销，保留现状' : '取消写入')
      : action === 'now' ? (undo ? '立即撤销' : '立即生效')
      : undo ? '撤销补丁' : !p.outputPath ? '采纳建议' : p.target === 'plugin' ? '导出开发待办' : '批准补丁';
    if (!p.approvalHash || !p.diff || !p.path || !Object.hasOwn(PATCH_TARGETS, p.target) ||
        ((managed || p.target === 'plugin') && p.outputPath !== p.path)) throw new Error('规则预览不完整，请刷新后重试');
    const answer = await dialog.ask({
      title: `${verb} · ${PATCH_TARGETS[p.target]} #${p.proposalId}`,
      message: [cancel ? '仅取消本次排队。' : p.notice, !cancel && managed ? CACHE_NOTE : ''].filter(Boolean).join('\n'),
      lines: [
        reviewGate,
        p.target === 'plugin' && p.pluginVersion ? `发现版本：v${p.pluginVersion}` : '',
        p.target === 'plugin' && p.versionOutdated && p.pluginUpgradeNotice ? p.pluginUpgradeNotice : '',
        p.path, p.outputPath && p.outputPath !== p.path ? `仅导出至 ${p.outputPath}` : '',
        rollback ? '只回退已写入的补丁，保留当前记忆和档位。' :
          p.memoryId ? `记忆 #${p.memoryId} · ${undo ? 'T4 → ' + p.fromTier : p.fromTier + ' → T4'}` : '',
        undo
          ? (p.target === 'plugin' ? '已导出开发待办（撤销将删除该待办文件）' : '原审批差异（撤销将还原下列修改）')
          : (p.target === 'plugin' ? '开发待办内容' : '审批差异'), p.diff
      ],
      choices: managed && !cancel && action !== 'now' ? [
        { value: 'auto', label: '无热缓存时执行（推荐）' },
        { value: 'now', label: '立即执行，接受缓存重建' }
      ] : undefined,
      danger: action === 'now' || undo || cancel, okLabel: project && !cancel ? '核对项目文件' : verb
    });
    if (!answer.ok || deps.disposed()) return null;
    const immediate = action === 'now' || answer.choice === 'now';
    if (!cancel && project && !await deps.confirmProject(
      `再次确认${verb}`,
      `仅改动下面的项目专用规则文件，可能随 Git 共享。天工不会自动提交。${immediate ? '立即执行可能使活跃会话重建提示缓存。' : '将等待热缓存过期。'}`,
      p.outputPath
    )) return null;
    if (deps.disposed()) return null;
    return {
      proposalId: p.proposalId, approvalHash: p.approvalHash,
      ...(action !== 'approve' ? { expectedStatus: p.status } : {}),
      ...(!cancel ? { confirmProject: project, immediate } : {})
    };
  }

  function approve(item: EvolutionInboxItem, workspaceRoot: string, feedback: ReviewDeps['feedback'], current: () => boolean) {
    return run(async () => {
      const proposalId = item.id;
      const params = { proposalId, workspaceRoot: workspaceRoot || undefined };
      let approval: Record<string, unknown> | null;
      if (item.targetKind === 'tiangong_calibration') {
        const { settingPath, currentValue, suggestedValue, reason } = item.draftPayload || {};
        if (typeof settingPath !== 'string' || currentValue === undefined || suggestedValue === undefined) {
          throw new Error('缺少设置项或新旧值，不能批准这条旧建议。请驳回后重新提炼。');
        }
        const answer = await dialog.ask({
          title: '应用单项校准',
          message: '立即修改本机全局默认设置，影响使用该默认值的所有项目。若当前值已有变化，天工会中止。可在校准记录中单独撤销。',
          lines: [settingText(settingPath, currentValue, suggestedValue), String(reason || '')],
          okLabel: '批准并应用'
        });
        approval = answer.ok ? {} : null;
      } else {
        const p = await callHost('evolution.previewChange', params);
        if (deps.disposed() || !current()) return null;
        if (dialog.isOpen()) throw new Error('请先完成当前确认，再重新预览');
        if (!p?.ok || p.proposalId !== proposalId || !p.approvalHash ||
            (item.draftPayload.memoryId && p.memoryId !== item.draftPayload.memoryId) ||
            (item.targetKind === 'rule_patch' && p.target !== item.draftPayload.target) ||
            (item.targetKind === 'tier_change' && p.toTier !== item.draftPayload.toTier)) {
          throw new Error(p?.error || '预览已失效，请重新核对');
        }
        const gate = isReport(item) && item.evidence.sourceKind === 'review' &&
          (item.targetKind === 'rule_patch' || p.toTier === 'T3') ? REVIEW_GATE : '';
        if (item.targetKind === 'rule_patch') {
          approval = await confirmPatch(p, 'approve', gate);
        } else {
          const answer = await dialog.ask({
            title: '核对记忆档位变更',
            message: '批准后调整这条记忆的送达方式。可在记忆详情的时间线撤销。',
            lines: [gate, ...tierLines(p, workspaceRoot || item.workspaceName || '')], okLabel: '批准调档', danger: p.guard?.mode === 'deny'
          });
          approval = answer.ok ? { approvalHash: p.approvalHash } : null;
        }
      }
      if (!approval || deps.disposed() || !current()) return null;
      const result = await callHost('evolution.decideProposal', { ...params, ...approval, action: 'approve_private' });
      if (result?.ok !== true || result.requiresConfirmation) throw new Error(result?.error || '未能确认审批结果，请核对记录');
      const suffix = (result.permitPending ? ' · 守卫许可待同步' : '') + (result.indexPending ? ' · 索引待更新' : '');
      if (item.targetKind === 'rule_patch') return `规则 #${proposalId} · ${patchStatus(result)}${suffix}`;
      if (item.targetKind === 'tier_change') return `记忆 #${item.draftPayload.memoryId} 已调整至 ${result.tier}${suffix}`;
      return result.before === result.after && result.id === null ? '已批准，设置值相同，无需修改。' : '已应用本机单项设置，可在校准记录中撤销。';
    }, feedback);
  }

  function patchRow(p: Patch) {
    const row = createEl('article', 'evo-diff');
    const queued = p.status === 'queued' || p.status === 'undo_queued';
    row.append(createEl('h4', 'evo-diff-title', `#${p.proposalId} ${PATCH_TARGETS[p.target] || '规则'} · ${patchStatus(p)}`),
      createEl('span', 'hint', [formatDateTime(p.updatedMs), p.memoryId ? `记忆 #${p.memoryId}` : '', p.outputPath || p.path].filter(Boolean).join(' · ')));
    const details = createEl('details');
    details.append(createEl('summary', 'evo-evidence-summary', '审批差异与处理记录'), createEl('p', 'hint', p.notice),
      createEl('pre', 'evo-mc-text', p.diff));
    for (const event of p.history || []) {
      details.appendChild(createEl('div', 'hint', `${formatDateTime(event.ts)} · ${patchStatus(event)}${event.immediate ? ' · 立即执行' : ''}`));
    }
    const actions = createEl('div', 'evo-item-actions');
    const add = (action: 'now' | 'cancel' | 'undo', label: string, method: string) => {
      const button = createButton(label);
      button.setAttribute(`data-patch-${action}`, String(p.proposalId));
      button.addEventListener('click', () => { void run(async () => {
        const params = await confirmPatch(p, action);
        if (!params) return null;
        const result = await callHost(method, params);
        if (!result?.ok) throw new Error(result?.error || '未能确认规则状态');
        return `规则 #${p.proposalId} · ${patchStatus(result)}${result.indexPending ? ' · 索引待更新' : ''}`;
      }); });
      actions.appendChild(button);
    };
    if (p.status === 'rollback_queued') {
      add('now', '立即回退规则', 'evolution.applyRulePatchNow');
    } else if (queued) {
      add('now', p.status === 'queued' ? '立即生效' : '立即撤销', 'evolution.applyRulePatchNow');
      add('cancel', p.status === 'queued' ? '取消写入' : '取消撤销', 'evolution.cancelRulePatch');
    } else if (['applied', 'exported', 'undo_conflict'].includes(p.status)) {
      add('undo', p.status === 'undo_conflict' ? '重试撤销' : '撤销补丁', 'evolution.undoRulePatch');
    }
    row.append(details, actions);
    return row;
  }

  function calibrationRow(c: Calibration) {
    const row = createEl('div', 'evo-sk-host');
    row.append(createEl('span', 'hint', formatDateTime(c.ts)),
      createEl('span', '', settingText(c.settingPath, c.before, c.after)));
    if (c.undoneMs) {
      row.appendChild(createEl('span', 'status-pill is-muted', `已撤销 · ${formatDateTime(c.undoneMs)}`));
    } else {
      const button = createButton('撤销校准');
      button.setAttribute('data-undo-calibration', String(c.id));
      button.addEventListener('click', () => { void run(async () => {
        const answer = await dialog.ask({
          title: '撤销本机校准', message: '只还原以下设置项。若应用后又有调整，请先核对最新记录。',
          lines: [settingText(c.settingPath, c.after, c.before)], okLabel: '撤销校准'
        });
        if (!answer.ok || deps.disposed()) return null;
        const result = await callHost('evolution.undoCalibration', { id: c.id });
        if (!result?.ok) throw new Error(result?.error || '未能确认撤销结果');
        return `已撤销校准 · ${c.settingPath}`;
      }); });
      row.appendChild(button);
    }
    return row;
  }

  async function load() {
    const request = ++seq;
    const filter = ruleMemoryId;
    async function loadRules(beforeSeq?: number) {
      const pending = ['queued', 'undo_queued', 'rollback_queued'];
      const pageSize = 25;
      try {
        const response = await callHost('evolution.listRulePatches', {
          limit: pageSize + 1, ...(filter ? { memoryId: filter } : {}), ...(beforeSeq ? { beforeSeq } : {})
        });
        if (request !== seq || deps.disposed()) return;
        const rows: Patch[] = Array.isArray(response?.items) ? response.items : [];
        const items = rows.slice(0, pageSize);
        const next = items.at(-1)?.seq;
        const count = items.filter(p => pending.includes(p.status)).length;
        const conflicts = items.filter(p => ['conflict', 'undo_conflict'].includes(p.status)).length;
        const label = filter ? '记忆 #' + filter : '全部项目';
        rules.textContent = '';
        rules.appendChild(createEl('summary', 'evo-evidence-summary',
          `${label}的规则记录（本页 ${items.length}） · 排队 ${count}${conflicts ? ' · 冲突 ' + conflicts : ''}`));
        const nav = createEl('div', 'evo-item-actions');
        const navigate = (label: string, action: () => void) => {
          const button = createButton(label);
          button.addEventListener('click', action);
          nav.appendChild(button);
        };
        if (filter) navigate('查看全部项目', () => { ruleMemoryId = undefined; void load(); });
        if (beforeSeq) navigate('返回最新记录', () => { void loadRules(); });
        if (rows.length > pageSize && next) navigate('更早的记录', () => { void loadRules(next); });
        rules.appendChild(nav);
        if (!items.length) rules.appendChild(createEl('p', 'hint', '暂无处理记录。'));
        for (const item of items) rules.appendChild(patchRow(item));
      } catch (err) {
        if (request !== seq || deps.disposed()) return;
        rules.textContent = '';
        rules.appendChild(createEl('summary', 'hint is-error', errorMessage(err, '读取失败，请刷新')));
      }
    }
    const render = async <T>(box: HTMLElement, method: string, title: (items: T[]) => string, view: (item: T) => HTMLElement) => {
      try {
        const result = await callHost(method, {});
        if (request !== seq || deps.disposed()) return;
        const items: T[] = Array.isArray(result?.items) ? result.items : [];
        box.textContent = '';
        box.appendChild(createEl('summary', 'evo-evidence-summary', title(items)));
        if (!items.length) box.appendChild(createEl('p', 'hint', '暂无处理记录。'));
        for (const item of items) box.appendChild(view(item));
      } catch (err) {
        if (request !== seq || deps.disposed()) return;
        box.textContent = '';
        box.appendChild(createEl('summary', 'hint is-error', title([]) + ' · ' + errorMessage(err, '读取失败，请刷新')));
      }
    };
    await Promise.all([
      loadRules(),
      render<Calibration>(settings, 'evolution.listCalibrations', items => `本机校准记录（${items.length}）`, calibrationRow)
    ]);
  }
  return { root, approve, load, openRules: (memoryId?: number) => { ruleMemoryId = memoryId; rules.open = true; } };
}
