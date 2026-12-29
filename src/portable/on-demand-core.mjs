/**
 * 天工跨宿主按需静默唤醒内核（通道 D：UI Craft 前端工艺 + 通道 F：CodeGraph 索引感知）
 * - 复用现有纯探测逻辑（意图识别、4 套 Preset 预判、DESIGN.md/.tiangong/design-system.md 查找、.codegraph 探测）
 * - 输出完全宿主化文案，零 AG 专属路径与工具名泄露
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { detectCodegraphWorkspace } from '../core/codegraph-detect.mjs';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { hasEscapeHatch } from '../modules/quota-guard/escape-hatch.mjs';
import {
  detectUiCraftPreset,
  findProjectDesignSystemPath,
  hasFrontendUiIntent,
  hasUiCraftSlashCommand
} from '../modules/quota-guard/on-demand-inject.mjs';

function collectRoots(cwd) {
  if (!cwd) return [];
  try {
    const abs = resolve(cwd);
    return existsSync(abs) ? [abs] : [];
  } catch {
    return [];
  }
}

export function formatPortableUiCraftAwakening({
  host,
  signalLabel,
  preset,
  designSystemPath,
  runtimePaths
}) {
  const skillPath = runtimePaths?.uiCraftSkillPath || 'ui-craft/SKILL.md';
  const auditCli = runtimePaths?.uiAuditCliPath || '';
  const lines = [
    `【天工 UI Craft 唤醒】（信号：${signalLabel} | 推荐 Preset：${preset}）前端交互与视觉工艺规范请按需读取：${skillPath}`,
    designSystemPath
      ? `- 项目设计真相源已存在：${designSystemPath}（局部修改严禁擅自换色板/圆角/平行样式体系，须先读取并严格沿用）。`
      : '- 动工前先输出 1 行白话 Design Read；若为新建前端项目或整页大改版，先建立 .tiangong/design-system.md 锁定色板/字阶/间距与红线；若为已有项目局部修改，严格沿用既有 CSS 变量与组件体系。',
    '- 技能分工：基础交互原语/间距层级/四态完备/竞态防护/去模板味按 ui-craft 直接落地；前沿原生 Web API 按需外查 modern-web-guidance；docs/ 离线评审 HTML 走 html-doc。',
    auditCli
      ? `- 前端改动交付前可运行静态体检：node "${auditCli}" --git-diff --text（单次跳过 #skip-ui-craft）。`
      : '- 如本轮仅做纯后端逻辑或临时跳过前端工艺提示，请在消息中附带 #skip-ui-craft。'
  ];
  if (host === 'codex') {
    lines.push('- 视觉与交互实测优先使用内置 @browser 打开本地服务核验。');
  }
  return redactCredentialText(lines.join('\n'));
}

export function formatPortableCodegraphMessage(host, projectPath) {
  const cleanPath = String(projectPath || '').replace(/\\/g, '/').trim();
  if (!cleanPath) return '';
  const toolHint = host === 'codex'
    ? '若已接入 CodeGraph MCP，跨文件调用链、符号定位与修改前影响面探索优先调用 `codegraph_explore`（传入 `projectPath`），或在终端运行 `codegraph explore`。'
    : '若已接入 CodeGraph MCP，跨文件调用链、符号定位与修改前影响面探索优先调用 `codegraph_explore`（传入 `projectPath`，返回源码视同已读）。';
  return redactCredentialText([
    `【天工 CodeGraph 已索引】本工作区（${cleanPath}）存在 .codegraph/ 符号知识图谱（实时增量同步）。`,
    `- ${toolHint}`,
    '- 分工边界：已知 1–2 个具体文件/行段直接定点读取；字面文本/正则/配置/文档检索走常规搜索工具（单次跳过 #skip-codegraph）。'
  ].join('\n'));
}

/**
 * 在 UserPromptSubmit 阶段评估 UI Craft 意图唤醒
 */
export function evaluatePromptUiCraftAwakening({ host, cwd, prompt, ledger, guardSettings, runtimePaths }) {
  try {
    if (!guardSettings?.enabled || guardSettings?.uiCraft?.enabled === false) return null;
    if (hasEscapeHatch(String(prompt || ''), '#skip-ui-craft')) return null;

    const isSlash = hasUiCraftSlashCommand(prompt);
    const isIntent = !isSlash && hasFrontendUiIntent(prompt);
    if (!isSlash && !isIntent) return null;

    const dedupeKey = isSlash ? `uiCraft::slash::t${ledger?.turnSeq || 0}` : 'uiCraft::session';
    if (!isSlash && ledger?.notified?.[dedupeKey]) return null;
    if (isSlash && ledger?.notified?.[dedupeKey]) return null;

    const roots = collectRoots(cwd);
    const preset = detectUiCraftPreset({ workspaceRoots: roots, lastUserInput: prompt, matchedUiPaths: [] });
    const designSystemPath = findProjectDesignSystemPath(roots);
    return {
      dedupeKey,
      text: formatPortableUiCraftAwakening({
        host,
        signalLabel: isSlash ? '显式 /ui-craft' : '前端意图',
        preset,
        designSystemPath,
        runtimePaths
      })
    };
  } catch {
    return null;
  }
}

/**
 * 在 PostToolUse 阶段评估前端文件轨迹补唤醒（仅在尚未唤醒时触发一次）
 */
export function evaluateFileTrailUiCraftAwakening({ host, cwd, matchedUiPaths, prompt, ledger, guardSettings, runtimePaths }) {
  try {
    if (!guardSettings?.enabled || guardSettings?.uiCraft?.enabled === false) return null;
    if (!Array.isArray(matchedUiPaths) || matchedUiPaths.length === 0) return null;
    if (hasEscapeHatch(String(prompt || ''), '#skip-ui-craft')) return null;

    const dedupeKey = 'uiCraft::session';
    if (ledger?.notified?.[dedupeKey]) return null;

    const roots = collectRoots(cwd);
    const preset = detectUiCraftPreset({ workspaceRoots: roots, lastUserInput: prompt, matchedUiPaths });
    const designSystemPath = findProjectDesignSystemPath(roots);
    return {
      dedupeKey,
      text: formatPortableUiCraftAwakening({
        host,
        signalLabel: '前端文件轨迹',
        preset,
        designSystemPath,
        runtimePaths
      })
    };
  } catch {
    return null;
  }
}

/**
 * 在 SessionStart / UserPromptSubmit 阶段评估 CodeGraph 工作区感知
 */
export function evaluatePortableCodegraphAwakening({ host, cwd, prompt, ledger, guardSettings }) {
  try {
    if (!guardSettings?.enabled || guardSettings?.codegraph?.enabled === false) return null;
    if (hasEscapeHatch(String(prompt || ''), '#skip-codegraph')) return null;

    const detected = detectCodegraphWorkspace(collectRoots(cwd));
    if (!detected?.found || !detected.projectPath) return null;

    const dedupeKey = `codegraph::${detected.projectPath.toLowerCase()}`;
    if (ledger?.notified?.[dedupeKey]) return null;

    const text = formatPortableCodegraphMessage(host, detected.projectPath);
    if (!text) return null;
    return { dedupeKey, text };
  } catch {
    return null;
  }
}

const PORTABLE_KB_SLASH_RE = /(?:^|[\s(（【\[])\/kb(?:-(audit|init|sync)|\s+(audit|init|sync))(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const PORTABLE_KB_AUDIT_RE = /(?:评估|体检|盘点|清理|排查|审查|核验|复核|整理).{0,16}(?:过时|冗余)?(?:记忆|外部记忆|项目规则|项目文档|知识资产|演进收件箱|待审提案|天工.{0,6}收件箱)|(?:记忆|规则|项目文档|演进收件箱).{0,12}(?:哪些过时|有没有过时|定期评估|整体评估)/i;
const PORTABLE_KB_SINGLE_CORRECTION_RE = /(?:这|那|该|刚才这|刚才那)条.{0,8}记忆|#memory-stale\b/i;
const PORTABLE_KB_INIT_RE = /(?:给|为)?(?:这个|当前|该)?(?:新|旧|老)?项目.{0,12}(?:初始化|建档|创建|建立).{0,16}(?:索引|项目地图|宏观地图|文档索引)/i;
const PORTABLE_KB_SYNC_RE = /(?:同步|刷新|更新).{0,14}(?:项目地图|宏观地图|项目文档索引|项目索引|文档水位)/i;

/**
 * 跨宿主便携版 /kb（audit | init | sync）自然语言与显式指令按需唤醒
 */
export function evaluatePortableKbAwakening({ host = '', cwd, prompt, guardSettings, runtimePaths }) {
  try {
    if (!guardSettings?.enabled) return null;
    const raw = String(prompt || '').trim();
    if (!raw || hasEscapeHatch(raw, '#skip-kb')) return null;
    const slash = PORTABLE_KB_SLASH_RE.exec(raw);
    let mode = '';
    if (slash) {
      const matched = String(slash[1] || slash[2] || '').toLowerCase();
      mode = ['audit', 'init', 'sync'].includes(matched) ? matched : '';
    } else if (!PORTABLE_KB_SINGLE_CORRECTION_RE.test(raw) && !/(?:不要|不用|别|无需|先不|暂不)\s*(?:评估|体检|盘点|清理|排查|审查|核验|复核|整理|初始化|建档|同步|更新)/.test(raw)) {
      if (PORTABLE_KB_SYNC_RE.test(raw)) mode = 'sync';
      else if (PORTABLE_KB_INIT_RE.test(raw)) mode = 'init';
      else if (PORTABLE_KB_AUDIT_RE.test(raw)) mode = 'audit';
    }
    if (!mode) return null;
    const cleanCwd = String(cwd || '').replace(/\\/g, '/').trim();
    const wsArg = cleanCwd ? ` --workspace "${cleanCwd}"` : '';
    const cliPath = runtimePaths?.contextOpsCliPath
      || (runtimePaths?.runtimeRoot ? `${String(runtimePaths.runtimeRoot).replace(/\\/g, '/').replace(/\/+$/, '')}/dist/context-ops-cli.mjs` : '<PLUGIN_ROOT>/dist/context-ops-cli.mjs');
    const skillPath = runtimePaths?.kbSkillPaths?.[mode]
      || (host === 'codex' ? `tiangong-kb-${mode}/SKILL.md` : `kb-${mode}/SKILL.md`);
    const cmd = mode === 'init'
      ? `node "${cliPath}" init${wsArg} --json`
      : mode === 'sync'
        ? `node "${cliPath}" sync${wsArg} --refresh-auto --json`
        : `node "${cliPath}" audit${wsArg} --scope ${cleanCwd ? 'project' : 'all'} --json`;
    const modeHint = mode === 'audit'
      ? '再对照真实代码核实并经用户确认后落盘'
      : mode === 'init'
        ? '无死链或改规则冲突时默认直通落盘、按业务域源码实证填实业务能力路由并锁定水位线（收尾呈报供用户事后纠偏）'
        : '按硬漂移与语义复核线索定向核查 diff，纯地图微调直接更新并展示 diff 后推进水位线（删改用户文档/记忆须先确认）';
    return {
      mode,
      text: [
        `【天工知识资产与项目导航唤醒（/kb-${mode}）】`,
        `请先按 \`${skillPath}\` 运行确定性 CLI 获取账单：\`${cmd}\`，${modeHint}（单次跳过 #skip-kb）。`
      ].join('\n')
    };
  } catch {
    return null;
  }
}
