/**
 * 天工（TianGong）迁移与导入视图（方案 §9）：§2.6 产品迁移与数据归位结果、仓库文件迁移提示、外部导入（Claude 等）的
 * 开关与同步状态（已导入、已跳过、未关联、来源已删除、读取失败、上次同步时间）、常驻规则接入状态、项目 CLAUDE.md 引用提示
 * - 零受限 DOM 注入 API
 */

import type { InsightsHostCaller } from './insights-types';
import {
  createButton,
  createEl,
  errorMessage,
  formatDateTime,
  renderStateBox,
  type ChoiceDialogController
} from './evolution-common';

export interface MigrationImportDeps {
  callHost: InsightsHostCaller;
  dialog: ChoiceDialogController;
  getWorkspaces: () => Array<{ workspaceRoot: string; workspaceHash: string; name: string }>;
  onStatus?: (text: string, isError?: boolean) => void;
  onDataChanged?: () => void;
}

export interface MigrationImportController {
  load: () => Promise<void>;
  isLoadedOnce: () => boolean;
  markStale: () => void;
  dispose: () => void;
}

interface SourceStatus {
  id: string;
  label: string;
  enabled: boolean;
  available: boolean;
  configDir: string;
  hasProjectMemories: boolean;
  lastSyncAt: number;
  lastSyncOkAt: number;
  counts: { imported: number; skipped: number; unlinked: number; deleted: number; converted: number };
  skipped: Array<{ file: string; reason: string; reasonText: string; at: number }>;
  deleted: Array<{ file: string; memoryId: number; at: number }>;
  unlinked: Array<{ projectKey: string; status: string; candidates: string[]; files: number }>;
  projects: Array<{ projectKey: string; status: string; workspaceRoot: string; files: number; readFailed: boolean }>;
  readFailure: Array<{ scope: string; since: number; lastAt: number; code: string; stopped: boolean }> | null;
  detection: { projects: number; memoryFiles: number } | null;
  configError?: { code: string; message: string; backupPath: string } | null;
}

interface ConfigStatus {
  ok: boolean;
  path?: string;
  reason?: string;
  message?: string;
  backupPath?: string;
}

interface MigrationStatus {
  evolutionDb: Record<string, unknown> | null;
  product: Record<string, unknown> | null;
  relocation: Record<string, unknown> | null;
  repos: Array<Record<string, unknown>>;
  config: ConfigStatus | null;
}

interface RulesStatus {
  rulesFilePath: string;
  rulesFileExists: boolean;
  rulesFileEncoding?: string;
  encodingSupported?: boolean;
  rulesFileLink?: { target: string; dangling: boolean } | null;
  linkBlocked?: { reason: string; message: string } | null;
  globalPath: string;
  globalExists: boolean;
  referenceLine: string;
  connected: boolean;
  inlineOnly: boolean;
  pending: { action: string; requestedAt: number; reason: string } | null;
  lastAction: { action: string; at: number; ok: boolean; changed: boolean } | null;
  cacheNote: string;
}

interface ClaudeMdHint {
  workspaceRoot: string;
  agentsRulePath: string;
}

interface PersonalDocSourceInfo {
  path: string;
  displayPath: string;
  mode: string;
  sensitive: boolean;
  enabled: boolean;
  exists: boolean;
  label: string;
  hosts: string[];
}

interface PersonalDocsStatus {
  configOk: boolean;
  configError?: { code: string; message: string } | null;
  enabled: boolean;
  audit: {
    status: 'healthy' | 'warn' | 'critical';
    summary: {
      expandedFiles: number;
      totalExpandedLines: number;
      totalExpandedBytes: number;
      crossHostIssueCount: number;
      unindexedLargeDocCount: number;
    };
    personalDocs: {
      enabled: boolean;
      defaultDir: string;
      fileCount: number;
      sectionCount: number;
      pointerCount: number;
      contentCount: number;
      configuredSources: PersonalDocSourceInfo[];
    };
    suggestions: string[];
  };
}

const RELOCATION_DB_LABELS: Record<string, string> = {
  moved: '已移入天工目录备份',
  nothing: '插件数据目录里没有旧库',
  not_migrated: '旧库尚未迁移（仍在使用旧位置）',
  unverified: '新库校验未通过，旧库保留',
  diverged: '旧库里有迁移后新增的内容，未归位，需要你处理',
  locked: '旧库被命令行独占，稍后重试',
  busy: '旧库被占用，稍后重试',
  failed: '移动失败'
};

// 旧库分歧提示用
const LEGACY_TABLE_LABELS: Record<string, string> = {
  friction_signals: '线索',
  evolution_inbox: '收件箱提案',
  project_memories: '记忆'
};

// evolution.db 迁移状态
const EVOLUTION_DB_STATUS_LABELS: Record<string, string> = {
  migrated: '已迁入天工目录',
  remigrated: '已从旧库重新迁入天工目录',
  home_db_missing: '天工目录里的库不存在，已新建空库'
};

const UNLINKED_LABELS: Record<string, string> = {
  unlinked: '对应不到已知工作区',
  ambiguous: '对应多个工作区（有歧义）'
};

// 仓库文件迁移的跳过原因
const REPO_SKIP_LABELS: Record<string, string> = {
  claude_dir_link: '仓库的 .claude 是指向其他位置的链接（目录联接或符号链接），天工没有移动其中的文件，以免改动仓库之外的目录；需要迁移的天工文件请手工复制到本仓库的 .tiangong/',
  claude_dir_outside_repo: '仓库的 .claude 实际位于仓库之外，天工没有移动其中的文件；需要迁移的天工文件请手工复制到本仓库的 .tiangong/',
  tiangong_dir_link: '仓库的 .tiangong 是指向其他位置的链接，天工没有把文件移进去，以免把仓库里的文件移到仓库之外；改成普通目录后会自动迁移',
  tiangong_dir_outside_repo: '仓库的 .tiangong 实际位于仓库之外，天工没有把文件移进去；改成普通目录后会自动迁移',
  symlink: '是符号链接，没有移动',
  target_link: '迁移目标是链接，已保留原文件，请检查目标后重试',
  target_ignored: '迁移目标被 Git 忽略，已保留原文件。请检查忽略规则，解除后天工会自动重试',
  target_visible: '原文件被 Git 忽略，但已有目标可见。已保留两份文件，请核对目标是否需要提交',
  outside_repo: '实际位置在仓库之外，没有移动',
  not_file: '不是普通文件，没有移动',
  error: '移动失败（文件被占用或没有权限），稍后自动重试'
};

// config.json 读不出的原因
const CONFIG_REASON_LABELS: Record<string, string> = {
  linked: '是用户自管的链接或硬链接，请改用普通文件',
  parse_error: '不是合法的 JSON（例如多了逗号或少了引号）',
  encoding: '不是 UTF-8 文本',
  empty: '是空文件',
  too_large: '超过 256 KB',
  not_object: '顶层不是对象',
  not_file: '不是普通文件',
  read_error: '读取失败'
};

export function mountMigrationImport(panel: HTMLElement, deps: MigrationImportDeps): MigrationImportController {
  let disposed = false;
  let loadedOnce = false;
  let loading = false;
  let loadError = '';
  let seq = 0;
  let working = false;
  let migration: MigrationStatus | null = null;
  let sources: SourceStatus[] = [];
  let personalDocs: PersonalDocsStatus | null = null;
  let rules: RulesStatus | null = null;
  let claudeMdHints: ClaudeMdHint[] = [];
  let draftSourcePath = '';
  let draftSourceMode = 'auto';

  function section(title: string, id: string): HTMLElement {
    const sec = createEl('section', 'card evo-mi-section');
    sec.id = id;
    sec.appendChild(createEl('h3', 'evo-form-heading', title));
    return sec;
  }

  function kv(parent: HTMLElement, label: string, value: string, attr = '') {
    const row = createEl('div', 'evo-mi-kv');
    row.appendChild(createEl('span', 'evo-mi-k', label));
    const v = createEl('span', 'evo-mi-v', value);
    if (attr) v.setAttribute('data-mi-field', attr);
    row.appendChild(v);
    parent.appendChild(row);
  }

  function renderPersonalDocs(): HTMLElement {
    const sec = section('个人规则与环境索引', 'evo-mi-personal-docs');
    sec.appendChild(createEl('p', 'hint', '只读节级索引：把低频个人规则和重型环境档案从常驻规则下沉到按需送达；敏感环境文档仅送行号指针，不向无关会话泄露正文。'));
    if (!personalDocs) {
      sec.appendChild(createEl('p', 'hint', '未读取到个人规则索引状态。'));
      return sec;
    }
    const { audit } = personalDocs;
    const head = createEl('div', 'evo-mi-source-head');
    const swId = 'evo-mi-personal-docs-enabled';
    const lbl = createEl('label', 'evo-mc-switch-label', '启用个人规则与环境节级索引');
    lbl.setAttribute('for', swId);
    const sw = createEl('input') as HTMLInputElement;
    sw.type = 'checkbox';
    sw.id = swId;
    sw.setAttribute('switch', '');
    sw.checked = personalDocs.enabled;
    sw.disabled = working || !personalDocs.configOk;
    sw.addEventListener('change', () => { void togglePersonalDocsEnabled(sw.checked); });
    head.append(lbl, sw);

    const statusTone = audit.status === 'critical' ? 'is-danger' : (audit.status === 'warn' ? 'is-warn' : 'is-ok');
    const statusLabel = audit.status === 'critical'
      ? '常驻规则逼近截断线'
      : (audit.status === 'warn' ? '建议瘦身或建索引' : '常驻体积健康');
    const pill = createEl('span', `status-pill ${statusTone}`, statusLabel);
    pill.setAttribute('data-personal-audit-status', audit.status);
    head.appendChild(pill);
    sec.appendChild(head);

    const kb = (audit.summary.totalExpandedBytes / 1024).toFixed(1);
    kv(sec, '常驻展开体积', `${audit.summary.expandedFiles} 份 / ${audit.summary.totalExpandedLines} 行 / ${kb} KB（截断上限 24 KB）`, 'personal-expanded');
    kv(sec, '已索引章节', `${audit.personalDocs.fileCount} 份文档 / ${audit.personalDocs.sectionCount} 节（正文 ${audit.personalDocs.contentCount}，指针 ${audit.personalDocs.pointerCount}）`, 'personal-indexed');
    kv(sec, '默认目录', audit.personalDocs.defaultDir || '~/.tiangong/personal', 'personal-default-dir');

    if (audit.suggestions.length > 0) {
      const tipBox = createEl('div', 'evo-mi-warn');
      for (const tip of audit.suggestions) {
        tipBox.appendChild(createEl('p', 'hint', tip));
      }
      sec.appendChild(tipBox);
    }

    const list = audit.personalDocs.configuredSources || [];
    if (list.length > 0) {
      const ul = createEl('ul', 'evo-mi-list');
      for (const item of list) {
        const li = createEl('li', 'evo-mi-list-item');
        const modeText = item.mode === 'pointer' || item.sensitive ? '指针/敏感' : (item.mode === 'content' ? '正文' : '自动');
        const existsText = item.exists ? '' : '（路径不存在）';
        li.appendChild(createEl('span', 'evo-mi-item-text', `${item.displayPath} [${modeText}]${existsText}`));
        const delBtn = createButton('移除', 'btn btn-sm');
        delBtn.disabled = working || !personalDocs.configOk;
        delBtn.addEventListener('click', () => { void removePersonalSource(item.path); });
        li.appendChild(delBtn);
        ul.appendChild(li);
      }
      sec.appendChild(ul);
    }

    const form = createEl('div', 'evo-mi-inline-form');
    const pathInput = createEl('input', 'evo-input') as HTMLInputElement;
    pathInput.type = 'text';
    pathInput.placeholder = '登记外部文档或目录路径，例如 ~/.claude/notes/本机环境.md';
    pathInput.value = draftSourcePath;
    pathInput.disabled = working || !personalDocs.configOk;
    pathInput.addEventListener('input', () => { draftSourcePath = pathInput.value; });

    const modeSelect = createEl('select', 'evo-select') as HTMLSelectElement;
    for (const [val, text] of [['auto', '自动判定'], ['pointer', '指针/敏感'], ['content', '情景正文']]) {
      const opt = createEl('option', '', text) as HTMLOptionElement;
      opt.value = val;
      if (val === draftSourceMode) opt.selected = true;
      modeSelect.appendChild(opt);
    }
    modeSelect.disabled = working || !personalDocs.configOk;
    modeSelect.addEventListener('change', () => { draftSourceMode = modeSelect.value; });

    const addBtn = createButton('登记只读源', 'btn btn-sm');
    addBtn.disabled = working || !personalDocs.configOk;
    if (working) addBtn.setAttribute('aria-busy', 'true');
    addBtn.addEventListener('click', () => { void addPersonalSource(); });
    form.append(pathInput, modeSelect, addBtn);
    sec.appendChild(form);
    return sec;
  }

  function renderSources(): HTMLElement {
    const sec = section('外部导入', 'evo-mi-external');
    sec.appendChild(createEl('p', 'hint', '可选、只读、单向：把其他工具里已有的记忆导入天工检索与送达，天工从不往这些目录写入。没有检测到对应工具时完全静默。'));
    if (sources.length === 0) {
      sec.appendChild(createEl('p', 'hint', '暂无外部来源。'));
      return sec;
    }
    for (const src of sources) {
      const box = createEl('div', 'evo-mi-source');
      box.setAttribute('data-source-id', src.id);
      const head = createEl('div', 'evo-mi-source-head');
      const swId = `evo-mi-source-${src.id}`;
      const lbl = createEl('label', 'evo-mc-switch-label', `导入 ${src.label} 项目记忆`);
      lbl.setAttribute('for', swId);
      const sw = createEl('input') as HTMLInputElement;
      sw.type = 'checkbox';
      sw.id = swId;
      sw.setAttribute('switch', '');
      sw.checked = src.enabled;
      // 天工配置读不出时开关状态未知：不让切换（切换会写配置，而天工不改写读不出的配置文件）
      sw.disabled = working || Boolean(src.configError) || (!src.available && !src.enabled);
      sw.addEventListener('change', () => { void setSourceEnabled(src, sw.checked); });
      head.append(lbl, sw);
      const statusText = !src.available
        ? `未检测到 ${src.label}`
        : (src.hasProjectMemories ? `检测到 ${src.detection?.projects ?? 0} 个项目的记忆` : '未发现项目记忆');
      const statusEl = createEl('span', `status-pill ${src.available ? 'is-info' : 'is-muted'}`, statusText);
      statusEl.setAttribute('data-source-detect', src.available ? (src.hasProjectMemories ? 'found' : 'empty') : 'missing');
      head.appendChild(statusEl);
      if (src.enabled && src.available && !src.configError) {
        const syncBtn = createButton('立即同步', 'btn btn-sm');
        syncBtn.setAttribute('data-source-sync', src.id);
        syncBtn.disabled = working;
        syncBtn.addEventListener('click', () => { void syncNow(src); });
        head.appendChild(syncBtn);
      }
      box.appendChild(head);
      if (src.configError) {
        const cfgNote = createEl('p', 'evo-error-text', '天工配置文件读不出，导入开关状态未知：已导入的记忆保持原状（不会停止送达，也暂不同步），不做检测；修正配置文件后自动恢复。');
        cfgNote.setAttribute('data-mi-field', 'sourceConfigError');
        box.appendChild(cfgNote);
      }
      if (src.available) kv(box, '配置目录', src.configDir);
      kv(box, '已导入', String(src.counts.imported), 'imported');
      kv(box, '已跳过', String(src.counts.skipped), 'skipped');
      kv(box, '未关联', String(src.counts.unlinked), 'unlinked');
      kv(box, '来源已删除', String(src.counts.deleted), 'deleted');
      if (src.counts.converted > 0) kv(box, '已转为天工记忆', String(src.counts.converted), 'converted');
      kv(box, '上次同步', src.lastSyncOkAt ? formatDateTime(src.lastSyncOkAt) : '尚未同步', 'lastSync');
      if (src.readFailure && src.readFailure.length > 0) {
        const fail = createEl('div', 'evo-mi-fail');
        fail.setAttribute('role', 'note');
        for (const f of src.readFailure) {
          fail.appendChild(createEl('p', 'evo-error-text', `读取失败（${f.code}）：${f.scope === 'root' ? '记忆目录' : f.scope.replace(/^project:/, '项目 ')}，自 ${formatDateTime(f.since)} 起${f.stopped ? '，已连续 7 天读不到，相关记忆已停止送达' : '，继续使用上次读到的内容'}`));
        }
        box.appendChild(fail);
      }
      if (src.skipped.length > 0) {
        const det = createEl('details', 'evo-mi-details');
        det.appendChild(createEl('summary', '', `已跳过的文件（${src.skipped.length}）`));
        const ul = createEl('ul', 'evo-mi-list');
        for (const s of src.skipped.slice(0, 100)) ul.appendChild(createEl('li', '', `${s.file}：${s.reasonText || s.reason}`));
        det.appendChild(ul);
        box.appendChild(det);
      }
      if (src.deleted.length > 0) {
        const det = createEl('details', 'evo-mi-details');
        det.appendChild(createEl('summary', '', `来源已删除（${src.deleted.length}）`));
        const ul = createEl('ul', 'evo-mi-list');
        for (const s of src.deleted.slice(0, 100)) ul.appendChild(createEl('li', '', `${s.file}${s.memoryId ? `（记忆 #${s.memoryId} 已停止送达，可在记忆台转为天工记忆保留）` : ''}`));
        det.appendChild(ul);
        box.appendChild(det);
      }
      if (src.unlinked.length > 0) {
        const unl = createEl('div', 'evo-mi-unlinked');
        unl.appendChild(createEl('h4', 'evo-mc-subtitle', `未关联的项目（${src.unlinked.length}）：导入但不送达，不猜测归属`));
        for (const u of src.unlinked.slice(0, 100)) {
          const row = createEl('div', 'evo-mi-unlinked-row');
          row.setAttribute('data-unlinked-project', u.projectKey);
          row.appendChild(createEl('code', 'evo-mi-code', u.projectKey));
          row.appendChild(createEl('span', 'hint', `${UNLINKED_LABELS[u.status] || u.status} · ${u.files} 个文件`));
          const selId = `evo-mi-link-${src.id}-${u.projectKey}`;
          const sel = createEl('select', 'evo-select') as HTMLSelectElement;
          sel.id = selId;
          sel.setAttribute('aria-label', `为 ${u.projectKey} 指定工作区`);
          const empty = document.createElement('option');
          empty.value = '';
          empty.textContent = '选择工作区';
          sel.appendChild(empty);
          const roots = new Map<string, string>();
          for (const c of u.candidates || []) roots.set(c, c);
          for (const w of deps.getWorkspaces()) roots.set(w.workspaceRoot, w.name ? `${w.name}（${w.workspaceRoot}）` : w.workspaceRoot);
          for (const [root, label] of roots) {
            const opt = document.createElement('option');
            opt.value = root;
            opt.textContent = label;
            sel.appendChild(opt);
          }
          const btn = createButton('关联', 'btn btn-sm');
          btn.setAttribute('data-link-project', u.projectKey);
          btn.disabled = working;
          btn.addEventListener('click', () => {
            if (!sel.value) {
              deps.onStatus?.('请先选择要关联的工作区', true);
              sel.focus();
              return;
            }
            void linkProject(src, u.projectKey, sel.value);
          });
          row.append(sel, btn);
          unl.appendChild(row);
        }
        box.appendChild(unl);
      }
      if (!src.enabled && src.counts.imported > 0) {
        box.appendChild(createEl('p', 'hint', '导入已关闭，已导入的记忆停止送达；需要保留的条目可在记忆台「转为天工记忆」。'));
      }
      sec.appendChild(box);
    }
    return sec;
  }

  function renderRules(): HTMLElement {
    const sec = section('天工常驻规则接入', 'evo-mi-rules');
    if (!rules) {
      sec.appendChild(createEl('p', 'hint', '读取接入状态失败。'));
      return sec;
    }
    sec.appendChild(createEl('p', 'hint', '天工学到的常驻规则写在天工目录 rules/global.md，经确认后在 Antigravity 用户级规则末尾加一行引用接入；天工只追加和删除这一行，不改你手写的内容。'));
    const stateText = rules.connected
      ? (rules.inlineOnly ? '已接入（引用写在其他文字中间，撤销需手工处理）' : '已接入')
      : '未接入';
    const pill = createEl('span', `status-pill ${rules.connected ? 'is-ok' : 'is-muted'}`, stateText);
    pill.id = 'evo-mi-rules-state';
    sec.appendChild(pill);
    const link = rules.rulesFileLink || null;
    const fileNote = link
      ? (rules.rulesFileExists ? '' : '（链接目标尚不存在）')
      : (rules.rulesFileExists ? '' : '（尚不存在，接入时创建）');
    kv(sec, '宿主规则文件', `${rules.rulesFilePath}${fileNote}`, 'rulesFile');
    if (link) {
      kv(sec, '链接目标', `${link.target}${rules.linkBlocked ? '' : (link.dangling ? '（不存在，接入时在这里创建）' : '（接入与撤销都写在这里，链接本身保留）')}`, 'rulesLinkTarget');
    }
    if (rules.rulesFileExists && rules.rulesFileEncoding) kv(sec, '文件编码', rules.rulesFileEncoding, 'rulesEncoding');
    kv(sec, '引用行', rules.referenceLine, 'referenceLine');
    const encodingBlocked = rules.encodingSupported === false;
    if (encodingBlocked) {
      const ambiguous = String(rules.rulesFileEncoding || '').startsWith('无法确定');
      const warn = createEl('p', 'hint', ambiguous
        ? '规则文件的编码无法确定，天工不会改写此文件。请手工在文件末尾加入或删除上面的引用行，或另存为 UTF-8 后重试。'
        : '规则文件的编码无法识别（支持 UTF-8、UTF-16、GBK），天工不改写这个文件；需要时请手工在文件末尾加入或删除上面的引用行。');
      warn.id = 'evo-mi-rules-encoding';
      sec.appendChild(warn);
    }
    const linkBlocked = Boolean(rules.linkBlocked);
    if (linkBlocked) {
      const warn = createEl('p', 'hint', rules.linkBlocked?.message || '规则文件是符号链接，链接目标写不了；请手工处理。');
      warn.id = 'evo-mi-rules-link';
      sec.appendChild(warn);
    }
    const writeBlocked = encodingBlocked || linkBlocked;
    kv(sec, '天工常驻规则', `${rules.globalPath}${rules.globalExists ? '' : '（尚不存在，接入时创建）'}`, 'globalFile');
    if (rules.pending) {
      const p = createEl('p', 'evo-sk-pending', `排队中：${rules.pending.action === 'connect' ? '接入' : '撤销'}（${formatDateTime(rules.pending.requestedAt)} 提交，等待没有运行中的会话且缓存过期后写入）`);
      p.id = 'evo-mi-rules-pending';
      sec.appendChild(p);
    }
    const actions = createEl('div', 'evo-item-actions');
    // 编码无法识别或无法确定、规则文件链接的目标写不了时不提供接入与撤销，只给上面的手工说明
    if (!writeBlocked && !rules.connected) {
      const btn = createButton('接入天工常驻规则', 'btn btn-sm btn-accent', 'btn-evo-rules-connect');
      btn.disabled = working;
      btn.addEventListener('click', () => { void changeRules('connect'); });
      actions.appendChild(btn);
    } else if (!writeBlocked && !rules.inlineOnly) {
      const btn = createButton('撤销接入', 'btn btn-sm btn-ghost', 'btn-evo-rules-disconnect');
      btn.disabled = working;
      btn.addEventListener('click', () => { void changeRules('disconnect'); });
      actions.appendChild(btn);
    }
    if (rules.pending) {
      const cancel = createButton('取消排队', 'btn btn-sm btn-ghost', 'btn-evo-rules-cancel');
      cancel.disabled = working;
      cancel.addEventListener('click', () => {
        void runWork(async () => {
          await deps.callHost('rules.cancelPending', {});
          deps.onStatus?.('已取消排队中的常驻规则写入');
        });
      });
      actions.appendChild(cancel);
    }
    sec.appendChild(actions);
    return sec;
  }

  function renderClaudeMd(): HTMLElement {
    const sec = section('项目 CLAUDE.md', 'evo-mi-claudemd');
    sec.appendChild(createEl('p', 'hint', '项目 CLAUDE.md 是规则不是记忆，天工不导入。下列工作区有 CLAUDE.md，但宿主规则没有引用它：可在仓库 .agents/AGENTS.md 末尾加一行引用（写入前确认，并加入 Git 本地排除）。'));
    if (claudeMdHints.length === 0) {
      sec.appendChild(createEl('p', 'hint', '没有需要处理的工作区。'));
      return sec;
    }
    const ul = createEl('ul', 'evo-mi-list');
    for (const h of claudeMdHints) {
      const li = createEl('li', 'evo-mi-claudemd-row');
      li.setAttribute('data-claudemd-workspace', h.workspaceRoot);
      li.appendChild(createEl('span', '', h.workspaceRoot));
      const btn = createButton('加引用', 'btn btn-sm');
      btn.disabled = working;
      btn.addEventListener('click', () => { void addClaudeMdReference(h); });
      li.appendChild(btn);
      ul.appendChild(li);
    }
    sec.appendChild(ul);
    return sec;
  }

  function renderConfig(): HTMLElement | null {
    const cfg = migration?.config || null;
    if (!cfg || cfg.ok !== false) return null;
    const sec = section('天工配置文件读不出', 'evo-mi-config');
    sec.setAttribute('role', 'alert');
    const reason = CONFIG_REASON_LABELS[String(cfg.reason || '')] || '读不出';
    const p = createEl('p', 'evo-error-text', `配置文件 ${String(cfg.path || 'config.json')} ${reason}。天工不会改写这个文件；读不出期间外部导入、技能生成宿主与「天工演进」工作区都按读不到处理，不做任何改动（不停止导入、不删除生成的技能、不新建「天工演进」项目）。`);
    p.setAttribute('data-mi-field', 'configError');
    sec.appendChild(p);
    if (cfg.backupPath) kv(sec, '原文件备份', String(cfg.backupPath), 'configBackup');
    sec.appendChild(createEl('p', 'hint', '请手工修正这个文件后保存，天工会自动恢复；如果不需要原有设置，也可以删除它，天工会重建默认配置（原有设置会丢失，「天工演进」项目编号也会重新生成）。'));
    return sec;
  }

  function repoSkipText(s: Record<string, unknown>): string {
    const reason = String(s.reason || '');
    if (s.code === 'EXCLUDE_INEFFECTIVE') return `${String(s.from || '')}：目标排除规则未生效，已保留原文件`;
    const label = REPO_SKIP_LABELS[reason] || reason || '已跳过';
    if (reason.endsWith('_dir_link') || reason.endsWith('_dir_outside_repo')) return label;
    return `${String(s.from || '')}：${label}${s.code && reason === 'error' ? `（${String(s.code)}）` : ''}`;
  }

  function renderMigration(): HTMLElement {
    const sec = section('迁移结果', 'evo-mi-migration');
    const product = migration?.product || null;
    if (!product) {
      sec.appendChild(createEl('p', 'hint', '产品迁移尚未执行（Sidecar 启动后自动执行一次）。'));
    } else {
      const statusLabel = product.status === 'done' ? '已完成' : (product.status === 'partial' ? '部分完成' : '失败');
      kv(sec, '产品迁移', `${statusLabel} · ${formatDateTime(Number(product.at || 0))}`, 'product');
      const mem = (product.memories || {}) as Record<string, number>;
      kv(sec, '记忆处理', `转成记忆文件 ${mem.convertedToFiles || 0} · 仓库共享经验 ${mem.repoShared || 0} · 审查清单条目退役 ${mem.retiredChecklist || 0} · 外部副本删除 ${mem.deletedExternalCopies || 0} · 进入情境提醒档 ${mem.tieredForReminders || 0}${mem.failed ? ` · 失败 ${mem.failed}` : ''}`, 'memories');
      const redaction = (product.redaction || {}) as Record<string, number>;
      kv(sec, '存量脱敏', `清洗 ${redaction.redacted || 0} 处`, 'redaction');
      if (product.error) sec.appendChild(createEl('p', 'evo-error-text', String(product.error)));
    }
    const db = migration?.evolutionDb || null;
    if (db) {
      const dbStatus = String(db.status || '');
      const dbLabel = EVOLUTION_DB_STATUS_LABELS[dbStatus];
      kv(sec, '演进数据库', dbLabel ? `${dbLabel}（${formatDateTime(Number(db.at || 0))}）` : `迁移失败：${String(db.error || '')}`, 'evolutionDb');
      if (dbStatus === 'home_db_missing' && db.backupDir) kv(sec, '此前的数据', String(db.backupDir), 'evolutionDbBackup');
    }
    const reloc = migration?.relocation || null;
    if (reloc) {
      const evo = (reloc.evolutionDb || {}) as Record<string, unknown>;
      const dbState = String(evo.state || '');
      const changed = dbState === 'diverged' && Array.isArray(evo.changedTables)
        ? evo.changedTables.map(t => LEGACY_TABLE_LABELS[String(t)] || String(t)) : [];
      const summary = changed.length ? '迁移后已有记录被修改或删除，未归位' : RELOCATION_DB_LABELS[dbState] || dbState || '-';
      kv(sec, '数据归位', `${reloc.status === 'done' ? '已完成' : '待完成'} · 旧库：${summary}`, 'relocation');
      const shared = Number((reloc.bridgeStates as Record<string, unknown> | undefined)?.pending) || 0;
      const tickets = Number((reloc.reviewTickets as Record<string, unknown> | undefined)?.pending) || 0;
      if (shared || tickets) {
        kv(sec, '待核对', `共享状态 ${shared} 项、审阅票据 ${tickets} 项。已保留原件，请核对文件是否可读、格式是否正确或与目标冲突，再重试归位。`, 'relocationRecords');
      }
      if (dbState === 'diverged') {
        const rows = (evo.rows || {}) as Record<string, number>;
        const parts = Object.keys(rows).map((t) => `${LEGACY_TABLE_LABELS[t] || t} ${Number(rows[t]) || 0} 条`);
        const origin = evo.reason === 'legacy_recreated'
          ? '旧库移走之后，旧版本进程又在原位置建了一个新库并写入内容'
          : '迁移之后，旧版本进程又往旧库里写了内容';
        const detail = changed.length
          ? `旧库中的${changed.join('、')}有修改或删除。${parts.length ? `另有新增的${parts.join('、')}未并入新库。` : ''}原件已保留在 ${String(evo.legacyPath || '')}。请先关闭旧版本进程，备份并核对两边的内容后再处理。`
          : `${origin}：其中${parts.join('、') || '线索之外的内容'}没有并入新库（线索已并入）。旧库留在原处未动：${String(evo.legacyPath || '')}。需要保留的内容请在记忆台手动补录；确认不再需要后，关闭旧版本进程并删除或移走这个文件，下一轮会自动完成归位。`;
        const note = createEl('p', 'hint', detail);
        note.setAttribute('data-mi-field', 'relocationDiverged');
        sec.appendChild(note);
      }
      const drafts = (reloc.skillDrafts || null) as Record<string, number> | null;
      if (drafts) kv(sec, '旧版技能草案', `迁进技能库 ${drafts.migrated || 0}${drafts.failed ? ` · 失败 ${drafts.failed}` : ''}`, 'skillDrafts');
    }
    const repos = migration?.repos || [];
    if (repos.length > 0) {
      sec.appendChild(createEl('h4', 'evo-mc-subtitle', `仓库文件迁移（.claude/ 移到 .tiangong/）`));
      for (const r of repos.slice(0, 50)) {
        const row = createEl('div', 'evo-mi-repo');
        row.setAttribute('data-repo-hash', String(r.workspaceHash || ''));
        const moved = Array.isArray(r.moved) ? r.moved.length : 0;
        const conflicts = Array.isArray(r.conflicts) ? r.conflicts.length : 0;
        const skipped = (Array.isArray(r.skipped) ? r.skipped : []) as Array<Record<string, unknown>>;
        const pendingExcludes = (Array.isArray(r.excludePending) ? r.excludePending : []).map((x) => String(x));
        const name = String(r.workspaceName || r.workspaceRoot || r.workspaceHash || '');
        row.appendChild(createEl('span', '', `${name}：移动 ${moved} 个文件${conflicts ? `，${conflicts} 个冲突（两份都保留）` : ''}${skipped.length ? `，${skipped.length} 项跳过` : ''}${r.needsCommit ? '，改动留在工作区待你提交' : ''}`));
        if (!r.acknowledgedAt && (r.needsCommit || conflicts > 0 || skipped.length > 0 || pendingExcludes.length > 0)) {
          const ack = createButton('知道了', 'btn btn-sm btn-ghost');
          ack.addEventListener('click', () => {
            void runWork(async () => {
              await deps.callHost('migration.acknowledgeRepo', { workspaceHash: r.workspaceHash });
            });
          });
          row.appendChild(ack);
        }
        sec.appendChild(row);
        if (skipped.length > 0) {
          const ul = createEl('ul', 'evo-mi-list');
          ul.setAttribute('data-mi-repo-skipped', String(r.workspaceHash || ''));
          for (const s of skipped.slice(0, 20)) ul.appendChild(createEl('li', '', repoSkipText(s)));
          sec.appendChild(ul);
        }
        if (pendingExcludes.length > 0) {
          const reason = r.excludeError === 'EXCLUDE_INEFFECTIVE'
            ? '排除规则未生效，请检查反向规则或目标是否已跟踪。'
            : r.excludeError === 'EXCLUDE_NOT_UTF8'
              ? 'Git 排除文件不是 UTF-8，请将 .git/info/exclude 另存为 UTF-8 后重试，或手工添加排除项。'
              : '写入 .git/info/exclude 失败，天工会在下次检查时补写，也可手工添加排除项。';
          const held = pendingExcludes.filter(path => skipped.some(s => s.to === path));
          const movedPaths = pendingExcludes.filter(path => !held.includes(path));
          const notes = [reason];
          if (held.length) notes.push(`已保留原文件，以下目标当前没有被忽略，暂缓迁移。 ${held.join('、')}`);
          if (movedPaths.length) notes.push(`以下路径当前没有被忽略，请不要提交。 ${movedPaths.join('、')}`);
          const note = createEl('p', 'evo-error-text', notes.join(' '));
          note.setAttribute('data-mi-repo-exclude-pending', String(r.workspaceHash || ''));
          sec.appendChild(note);
        }
      }
    }
    return sec;
  }

  function render() {
    if (disposed) return;
    panel.textContent = '';
    if (loading && !loadedOnce) {
      panel.appendChild(renderStateBox('正在读取迁移与导入状态…'));
      return;
    }
    if (loadError) {
      panel.appendChild(renderStateBox(`读取失败：${loadError}`, { error: true, onRetry: () => { void load(); } }));
      return;
    }
    const configSec = renderConfig();
    if (configSec) panel.appendChild(configSec);
    panel.append(renderSources(), renderPersonalDocs(), renderRules(), renderClaudeMd(), renderMigration());
  }

  async function load() {
    const mySeq = ++seq;
    loading = true;
    loadError = '';
    render();
    try {
      const [mig, ext, pd, rl, hints] = await Promise.all([
        deps.callHost('migration.getStatus', {}).catch(() => null),
        deps.callHost('external.getStatus', {}).catch(() => null),
        deps.callHost('personalDocs.getStatus', {}).catch(() => null),
        deps.callHost('rules.getStatus', {}).catch(() => null),
        deps.callHost('external.listProjectRuleHints', {}).catch(() => null)
      ]) as Array<Record<string, unknown> | null>;
      if (disposed || mySeq !== seq) return;
      migration = mig ? {
        evolutionDb: (mig.evolutionDb as Record<string, unknown>) || null,
        product: (mig.product as Record<string, unknown>) || null,
        relocation: (mig.relocation as Record<string, unknown>) || null,
        repos: Array.isArray(mig.repos) ? mig.repos as Array<Record<string, unknown>> : [],
        config: mig.config && typeof mig.config === 'object' ? mig.config as ConfigStatus : null
      } : null;
      sources = Array.isArray(ext?.sources) ? (ext!.sources as SourceStatus[]).map((s) => ({
        ...s,
        counts: s.counts || { imported: 0, skipped: 0, unlinked: 0, deleted: 0, converted: 0 },
        skipped: Array.isArray(s.skipped) ? s.skipped : [],
        deleted: Array.isArray(s.deleted) ? s.deleted : [],
        unlinked: Array.isArray(s.unlinked) ? s.unlinked : [],
        projects: Array.isArray(s.projects) ? s.projects : []
      })) : [];
      personalDocs = pd && typeof pd.audit === 'object' ? pd as unknown as PersonalDocsStatus : null;
      rules = rl && typeof rl.rulesFilePath === 'string' ? rl as unknown as RulesStatus : null;
      claudeMdHints = Array.isArray(hints?.items) ? hints!.items as ClaudeMdHint[] : [];
      loadedOnce = true;
    } catch (err) {
      if (disposed || mySeq !== seq) return;
      loadError = errorMessage(err, '读取迁移与导入状态失败');
    } finally {
      if (!disposed && mySeq === seq) {
        loading = false;
        render();
      }
    }
  }

  async function runWork(fn: () => Promise<void>) {
    if (working) return;
    working = true;
    render();
    try {
      await fn();
    } catch (err) {
      if (!disposed) deps.onStatus?.(`操作失败：${errorMessage(err, '请重试')}`, true);
    } finally {
      working = false;
      if (!disposed) await load();
    }
  }

  async function togglePersonalDocsEnabled(enabled: boolean) {
    await runWork(async () => {
      await deps.callHost('personalDocs.setEnabled', { enabled });
      deps.onStatus?.(enabled ? '已启用个人规则与环境节级索引' : '已关闭个人规则与环境节级索引');
      deps.onDataChanged?.();
    });
  }

  async function addPersonalSource() {
    const rawPath = draftSourcePath.trim();
    if (!rawPath) {
      deps.onStatus?.('请先输入要登记的本地 Markdown 文档或目录路径（支持 ~/ 开头）', true);
      return;
    }
    await runWork(async () => {
      const res = await deps.callHost('personalDocs.addSource', {
        path: rawPath,
        mode: draftSourceMode,
        sensitive: draftSourceMode === 'pointer'
      }) as { replaced?: boolean } | null;
      draftSourcePath = '';
      deps.onStatus?.(res?.replaced ? `已更新个人文档只读源：${rawPath}` : `已登记个人文档只读源：${rawPath}`);
      deps.onDataChanged?.();
    });
  }

  async function removePersonalSource(rawPath: string) {
    await runWork(async () => {
      await deps.callHost('personalDocs.removeSource', { path: rawPath });
      deps.onStatus?.(`已移除个人文档只读源：${rawPath}`);
      deps.onDataChanged?.();
    });
  }

  async function setSourceEnabled(src: SourceStatus, enabled: boolean) {
    await runWork(async () => {
      const res = await deps.callHost('external.setEnabled', { sourceId: src.id, enabled }) as { source?: SourceStatus } | null;
      deps.onStatus?.(enabled
        ? `已开启 ${src.label} 导入${res?.source ? `：已导入 ${res.source.counts?.imported ?? 0} 条` : ''}`
        : `已关闭 ${src.label} 导入，已导入的记忆停止送达`);
      deps.onDataChanged?.();
    });
  }

  async function syncNow(src: SourceStatus) {
    await runWork(async () => {
      await deps.callHost('external.syncNow', { sourceId: src.id });
      deps.onStatus?.(`已同步 ${src.label} 记忆`);
      deps.onDataChanged?.();
    });
  }

  async function linkProject(src: SourceStatus, projectKey: string, workspaceRoot: string) {
    await runWork(async () => {
      await deps.callHost('external.linkProject', { sourceId: src.id, projectKey, workspaceRoot });
      deps.onStatus?.(`已把 ${projectKey} 关联到 ${workspaceRoot}`);
      deps.onDataChanged?.();
    });
  }

  async function changeRules(action: 'connect' | 'disconnect') {
    const preview = await deps.callHost(action === 'connect' ? 'rules.connect' : 'rules.disconnect', {}).catch(() => null) as Record<string, unknown> | null;
    const answer = await deps.dialog.ask({
      title: action === 'connect' ? '接入天工常驻规则' : '撤销常驻规则接入',
      message: `${action === 'connect' ? '将在宿主用户级规则末尾追加下面这一行；' : '将从宿主用户级规则里删除下面这一行；'}${String(preview?.note || rules?.cacheNote || '')}`,
      lines: [String(preview?.targetPath || rules?.rulesFilePath || ''), String(preview?.line || rules?.referenceLine || '')],
      choices: [
        { value: 'auto', label: '等到没有热缓存时写入（推荐）', hint: '没有运行中的会话且缓存过期后自动写入' },
        { value: 'now', label: '立即写入', hint: '运行中的会话下一轮会重建一次提示缓存' }
      ],
      defaultChoice: 'auto',
      okLabel: action === 'connect' ? '接入' : '撤销'
    });
    if (!answer.ok) return;
    await runWork(async () => {
      const res = await deps.callHost(action === 'connect' ? 'rules.connect' : 'rules.disconnect', { confirm: true, mode: answer.choice === 'now' ? 'now' : 'auto' }) as { queued?: boolean; applied?: boolean } | null;
      deps.onStatus?.(res?.queued
        ? '已排队：没有运行中的会话且缓存过期后写入'
        : (action === 'connect' ? '已接入天工常驻规则' : '已撤销常驻规则接入'));
    });
  }

  async function addClaudeMdReference(h: ClaudeMdHint) {
    const answer = await deps.dialog.ask({
      title: '在仓库规则里引用 CLAUDE.md',
      message: '将在下面的文件末尾追加一行引用（文件不存在时创建）；该文件未被 Git 跟踪时加入 .git/info/exclude，不出现在待提交列表。',
      lines: [h.agentsRulePath, '@[项目规则](../CLAUDE.md)'],
      okLabel: '确认写入'
    });
    if (!answer.ok) return;
    await runWork(async () => {
      const res = await deps.callHost('external.addProjectRuleReference', { workspaceRoot: h.workspaceRoot, confirm: true }) as { excludeFailed?: boolean; excludeMessage?: string } | null;
      if (res?.excludeFailed) {
        deps.onStatus?.(String(res.excludeMessage || '引用已加入，但没能加入 Git 本地排除，该文件当前没有被忽略'), true);
        return;
      }
      deps.onStatus?.(`已在 ${h.workspaceRoot} 的 .agents/AGENTS.md 加入 CLAUDE.md 引用`);
    });
  }

  return {
    load,
    isLoadedOnce: () => loadedOnce,
    markStale: () => {
      loadedOnce = false;
    },
    dispose: () => {
      disposed = true;
      seq += 1;
    }
  };
}
