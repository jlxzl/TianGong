/**
 * 天工（TianGong）「演进与记忆」各子视图共用的界面工具：元素创建、时间格式、标签表与原生确认弹窗
 * - 零受限 DOM 注入 API，全量使用 createElement / textContent
 */

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function createButton(label: string, className = 'btn btn-sm', id = ''): HTMLButtonElement {
  const btn = createEl('button', className, label) as HTMLButtonElement;
  btn.type = 'button';
  if (id) btn.id = id;
  return btn;
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatDate(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '-';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatLastUsed(ts: number | null | undefined, now = Date.now()): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '未用到';
  const days = Math.floor((now - ts) / (24 * 3600 * 1000));
  if (days <= 0) return '今天用到';
  if (days < 30) return `${days} 天前用到`;
  return `${formatDate(ts)} 用到`;
}

export const MEMORY_TYPE_ORDER = ['feedback', 'user', 'lesson', 'project', 'reference'];

export const MEMORY_TYPE_LABELS: Record<string, string> = {
  feedback: '反馈',
  user: '用户',
  lesson: '经验',
  project: '项目',
  reference: '参考'
};

export const MEMORY_TYPE_HINTS: Record<string, string> = {
  feedback: '用户纠正或确认过的做法',
  user: '用户是谁、长期偏好',
  lesson: '避坑经验，可标注宿主',
  project: '项目决策、进行中的约束',
  reference: '外部资源指针、环境事实'
};

export const HEALTH_LABELS: Record<string, { label: string; tone: string }> = {
  observing: { label: '观察中', tone: 'is-muted' },
  effective: { label: '有效', tone: 'is-ok' },
  under_delivered: { label: '漏送', tone: 'is-warn' },
  over_delivered: { label: '误送', tone: 'is-warn' },
  not_holding: { label: '守不住', tone: 'is-danger' },
  conflicted: { label: '有冲突', tone: 'is-danger' },
  outdated: { label: '过时', tone: 'is-warn' },
  idle: { label: '闲置', tone: 'is-muted' },
  archived: { label: '归档', tone: 'is-muted' }
};

export const TIER_LABELS: Record<string, string> = {
  T0: 'T0 按需检索',
  T1: 'T1 开局索引',
  T2: 'T2 情境提醒',
  T3: 'T3 硬约束',
  T4: 'T4 常驻规则'
};

export const EXTERNAL_STATE_LABELS: Record<string, { label: string; tone: string }> = {
  active: { label: '跟随来源', tone: 'is-info' },
  deleted: { label: '来源已删除', tone: 'is-danger' },
  paused: { label: '已停止送达', tone: 'is-muted' },
  unreachable: { label: '来源读不到', tone: 'is-warn' },
  dismissed: { label: '已退役静音', tone: 'is-muted' }
};

export const REVISION_ACTION_LABELS: Record<string, string> = {
  review: '复审',
  review_rollback: '撤销复审',
  create: '新建',
  update: '修订',
  forget: '删除',
  retire: '退役',
  supersede: '被取代',
  restore: '恢复',
  health_adjust: '调整送达',
  health_rollback: '还原送达',
  tier_change: '审批调档',
  tier_rollback: '还原档位与守卫',
  guard_narrow: '收窄守卫',
  rule_patch: '应用常驻规则',
  rule_patch_undo: '撤销常驻规则',
  anchor_adjust: '校正锚点行号',
  anchor_rollback: '还原锚点行号',
  migrate: '自动调整',
  convert: '转为天工记忆'
};

export const ACTOR_LABELS: Record<string, string> = {
  model: '模型',
  approval: '审批',
  migration: '迁移',
  panel: '面板',
  file: '文件',
  import: '导入',
  cli: '命令行',
  auto: '自动'
};

export const EVENT_TYPE_LABELS: Record<string, string> = {
  archived: '归档',
  created: '记下',
  updated: '修订',
  forgotten: '删除',
  restored: '恢复',
  delivered: '送达',
  used: '用到',
  held: '守住',
  failed: '失守',
  missed: '漏送',
  misdelivered: '误送',
  corrected: '被纠正',
  guard_block: '守卫拦截',
  guard_pass: '守卫放行',
  guard_false_block: '守卫误拦',
  rule_patch: '已应用补丁',
  rule_patch_undo: '已撤销补丁',
  anchor_verified: '锚点核实',
  anchor_broken: '锚点失效',
  health_adjusted: '健康状态调整',
  related: '关联线索',
  source_deleted: '来源已删除',
  source_state: '来源状态',
  converted: '转为天工记忆'
};

export const CHANNEL_LABELS: Record<string, string> = {
  session_start: '开局补注',
  dispatch_brief: '派工补注',
  context_reminder: '情境提醒',
  guard: '命令守卫',
  rule_patch: '常驻规则',
  memory_get: '读取全文',
  memory_search: '检索',
  memory_health: '送达策略',
  memory_save: '即时记忆',
  memory_update: '即时修订',
  memory_forget: '即时删除',
  rollback: '撤销',
  panel: '面板',
  approval: '审批',
  migration: '迁移'
};

/**
 * 从证据对象里收集会话编号（键名含 conversation 或 session，深度不超过 3 层，最多 12 个）
 */
export function extractConversationIds(evidence: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const isConvId = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/.test(v);
  const walk = (val: unknown, keyHint: boolean, depth: number) => {
    if (out.length >= 12 || depth > 3 || val === null || val === undefined) return;
    if (typeof val === 'string') {
      if (keyHint && isConvId(val) && !seen.has(val)) {
        seen.add(val);
        out.push(val);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walk(item, keyHint, depth + 1);
      return;
    }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        walk(v, /conversation|session/i.test(k), depth + 1);
      }
    }
  };
  walk(evidence, false, 0);
  return out;
}

/**
 * 证据里的原话（quote / quotes / samples[].quote），去重最多 5 条
 */
export function extractQuotes(evidence: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim() && !out.includes(v.trim()) && out.length < 5) out.push(v.trim());
  };
  const walk = (val: unknown, depth: number) => {
    if (out.length >= 5 || depth > 3 || !val || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/^quotes?$/i.test(k)) {
        if (Array.isArray(v)) v.forEach(push);
        else push(v);
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  };
  walk(evidence, 0);
  return out;
}

export interface ChoiceOption {
  value: string;
  label: string;
  hint?: string;
}

export interface ChoiceDialogRequest {
  title: string;
  message: string;
  lines?: string[];
  choices?: ChoiceOption[];
  defaultChoice?: string;
  okLabel?: string;
  danger?: boolean;
}

export interface ChoiceDialogController {
  ask: (req: ChoiceDialogRequest) => Promise<{ ok: boolean; choice: string }>;
  isOpen: () => boolean;
  close: () => void;
  element: HTMLDialogElement;
}

/**
 * 原生 <dialog> 确认弹窗：标题、说明、要点行（路径、引用行等）、可选单选项；关闭后焦点归还触发元素
 */
export function createChoiceDialog(idPrefix: string): ChoiceDialogController {
  const dlg = createEl('dialog', 'confirm-dialog evo-confirm-dialog evo-choice-dialog') as HTMLDialogElement;
  dlg.id = `${idPrefix}-dialog`;
  dlg.setAttribute('aria-labelledby', `${idPrefix}-title`);
  const titleEl = createEl('h2', '', '');
  titleEl.id = `${idPrefix}-title`;
  const msgEl = createEl('p', 'evo-confirm-msg');
  msgEl.id = `${idPrefix}-message`;
  const linesBox = createEl('div', 'evo-confirm-path-box');
  linesBox.id = `${idPrefix}-lines`;
  const choicesBox = createEl('fieldset', 'evo-choice-group');
  choicesBox.id = `${idPrefix}-choices`;
  const actions = createEl('div', 'dialog-actions');
  const cancelBtn = createButton('取消', 'btn', `${idPrefix}-cancel`);
  const okBtn = createButton('确认', 'btn btn-accent', `${idPrefix}-ok`);
  actions.append(cancelBtn, okBtn);
  dlg.append(titleEl, msgEl, linesBox, choicesBox, actions);

  let returnFocus: HTMLElement | null = null;
  dlg.addEventListener('close', () => {
    const target = returnFocus;
    returnFocus = null;
    if (target && typeof target.focus === 'function' && (target as any).isConnected !== false) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        // 忽略焦点归还异常
      }
    }
  });

  function ask(req: ChoiceDialogRequest): Promise<{ ok: boolean; choice: string }> {
    if (dlg.open) dlg.close();
    const active = (typeof document !== 'undefined' ? document.activeElement : null) as HTMLElement | null;
    returnFocus = active && !dlg.contains(active) ? active : null;
    titleEl.textContent = req.title;
    msgEl.textContent = req.message;
    linesBox.textContent = '';
    const lines = Array.isArray(req.lines) ? req.lines.filter(Boolean) : [];
    for (const line of lines) linesBox.appendChild(createEl('code', 'evo-confirm-path-code evo-mc-text', line));
    if (lines.length === 0) linesBox.setAttribute('hidden', '');
    else linesBox.removeAttribute('hidden');
    choicesBox.textContent = '';
    let selected = req.defaultChoice || (req.choices && req.choices[0] ? req.choices[0].value : '');
    const choices = Array.isArray(req.choices) ? req.choices : [];
    if (choices.length === 0) {
      choicesBox.setAttribute('hidden', '');
    } else {
      choicesBox.removeAttribute('hidden');
      choices.forEach((c, idx) => {
        const row = createEl('label', 'evo-choice-row');
        const radio = createEl('input') as HTMLInputElement;
        radio.type = 'radio';
        radio.name = `${idPrefix}-choice`;
        radio.value = c.value;
        radio.id = `${idPrefix}-choice-${idx}`;
        radio.checked = c.value === selected;
        radio.addEventListener('change', () => {
          if (radio.checked) selected = c.value;
        });
        const text = createEl('span', 'evo-choice-text', c.label);
        row.append(radio, text);
        if (c.hint) row.appendChild(createEl('span', 'hint evo-choice-hint', c.hint));
        choicesBox.appendChild(row);
      });
    }
    okBtn.textContent = req.okLabel || '确认';
    okBtn.className = req.danger ? 'btn btn-danger' : 'btn btn-accent';
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cancelBtn.removeEventListener('click', onCancel);
        okBtn.removeEventListener('click', onOk);
        dlg.removeEventListener('cancel', onClose);
        dlg.removeEventListener('close', onClose);
        if (dlg.open) dlg.close();
        resolve({ ok, choice: selected });
      };
      const onCancel = () => finish(false);
      const onOk = () => finish(true);
      const onClose = () => finish(false);
      cancelBtn.addEventListener('click', onCancel);
      okBtn.addEventListener('click', onOk);
      dlg.addEventListener('cancel', onClose);
      dlg.addEventListener('close', onClose);
      dlg.showModal();
    });
  }

  return {
    ask,
    isOpen: () => Boolean(dlg.open),
    close: () => {
      if (dlg.open) dlg.close();
    },
    element: dlg
  };
}

/**
 * 统一的四态容器：加载中、错误（带重试）、空状态
 */
export function renderStateBox(text: string, opts: { error?: boolean; onRetry?: () => void; id?: string } = {}): HTMLElement {
  const box = createEl('div', opts.error ? 'evo-state-box is-error' : 'evo-state-box');
  const p = createEl('p', opts.error ? 'evo-error-text' : 'hint', text);
  if (opts.id) p.id = opts.id;
  box.appendChild(p);
  if (opts.onRetry) {
    const retry = createButton('重试');
    retry.addEventListener('click', () => opts.onRetry?.());
    box.appendChild(retry);
  }
  return box;
}

export function errorMessage(err: unknown, fallback: string): string {
  const msg = err && typeof err === 'object' && 'message' in err ? String((err as { message?: unknown }).message || '') : '';
  return msg || fallback;
}
