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
