/**
 * 天工跨宿主日常独立代码审查门禁内核（PreToolUse git commit + Stop 双出口）
 * - 基于轻量会话轨迹账本 + Git 变更统计判定，零 AG 私有库依赖
 * - 联动确定性静态扫描（ui-audit / repo-hygiene）与工作区自检清单（docs/review-checklist.md）
 * - 支持 #skip-review 逃生口、审查后继续改码自动失效、以及按 writeEpoch 去重防死循环
 */

import { existsSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { auditWorkspaceHygiene, formatHygieneFindings } from '../core/repo-hygiene-audit.mjs';
import { resolveRepoPrincipleDocPaths } from '../core/repo-tiangong.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../core/ui-static-audit.mjs';
import { hasEscapeHatch } from '../modules/quota-guard/escape-hatch.mjs';
import { isFrontendUiPath } from '../modules/quota-guard/helpers.mjs';
import { isSubstantiveCodePath } from '../modules/quota-guard/live-verification-guard.mjs';
import { collectGitSubstantiveMetrics, toClassifiablePath } from './ledger.mjs';

const HYGIENE_WATCH_RE = /(?:\.(?:md|json|ps1|ya?ml|toml|env|sh)$|(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$)/i;

function normalizePosix(p) {
  return String(p || '').trim().replace(/\\/g, '/');
}

function toPathKey(p) {
  const n = normalizePosix(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

export function resolveWorkspaceChecklists(cwd) {
  if (!cwd) return [];
  const root = resolve(cwd);
  const candidates = [
    join(root, 'docs', 'review-checklist.md'),
    join(root, '.tiangong', 'review-checklist.md')
  ];
  const found = [];
  for (const c of candidates) {
    try {
      if (existsSync(c)) found.push(normalizePosix(c));
    } catch {
      // Fail-Open
    }
  }
  return found;
}

function summarizeUiAndHygieneHints({
  substantiveFiles,
  frontendFiles,
  hygieneFiles,
  workspaceRoot,
  compatSettings,
  runtimePaths
}) {
  const lines = [];

  if (frontendFiles.length > 0) {
    try {
      const scanPaths = frontendFiles.map((f) => toClassifiablePath(f, workspaceRoot));
      const uiReport = auditFrontendFiles(scanPaths, { cwd: workspaceRoot });
      const totalHits = Number(uiReport?.summary?.total || 0);
      if (uiReport && totalHits > 0) {
        lines.push(`- 前端静态扫描命中 ${totalHits} 项线索（交盲审专家核实）：`);
        lines.push(formatUiAuditFindings(uiReport, { maxItems: 6 }));
      } else if (runtimePaths?.uiAuditCliPath) {
        lines.push(`- 涉及前端改动，审查前可运行静态体检：node "${runtimePaths.uiAuditCliPath}" --git-diff --workspace "${normalizePosix(workspaceRoot)}" --text`);
      }
    } catch {
      // Fail-Open
    }
  }

  if (hygieneFiles.length > 0) {
    try {
      const rhReport = auditWorkspaceHygiene(hygieneFiles, { workspaceRoot, settings: compatSettings });
      if (rhReport && (rhReport.blockCount > 0 || rhReport.warnCount > 0)) {
        lines.push(`- 仓库卫生线索（阻塞 ${rhReport.blockCount} / 警告 ${rhReport.warnCount}）：`);
        lines.push(formatHygieneFindings(rhReport, { maxItems: 5, includeWarnings: true }));
      }
    } catch {
      // Fail-Open
    }
  }

  if (substantiveFiles.length > 0 && runtimePaths?.verificationCliPath) {
    lines.push(`- 关联选测参考：node "${runtimePaths.verificationCliPath}" test-plan --workspace "${normalizePosix(workspaceRoot)}" --compact`);
  }

  return lines;
}

function buildHostReviewInstruction(host, runtimePaths) {
  const skillHint = runtimePaths?.reviewSkillPath
    ? `并严格遵循审查协议：${runtimePaths.reviewSkillPath}`
    : '并严格遵循天工 review 审查协议';

  if (host === 'claude') {
    return `- 请先使用只读子代理（推荐 Agent 工具指定 subagent_type="tiangong-reviewer" 或只读 Explore 子代理，严禁修改文件或执行写命令）对本次 git diff 做正交对抗盲审，${skillHint}。`;
  }
  if (host === 'codex') {
    return `- 请先派发独立只读审查子代理（如 spawn_agent 配合只读 review-agent 技能，严禁修改文件或提交）对本次 git diff 做正交对抗盲审，${skillHint}。`;
  }
  return `- 请先派发独立只读审查子代理对本次 git diff 做正交对抗盲审，${skillHint}。`;
}

/**
 * 评估日常独立代码审查门禁
 * @param {{
 *   host: string,
 *   exitKind: 'commit' | 'stop',
 *   cwd: string,
 *   lastUserPrompt: string,
 *   ledger: object,
 *   guardSettings: object,
 *   compatSettings: object,
 *   runtimePaths?: object,
 *   commitFiles?: string[]
 * }} input
 * @returns {{ blocked: boolean, reason?: string, dedupeKey?: string, metrics?: object }}
 */
export function evaluatePortableDailyReview(input) {
  try {
    const {
      host,
      exitKind,
      cwd,
      lastUserPrompt,
      ledger,
      guardSettings,
      compatSettings,
      runtimePaths,
      commitFiles
    } = input || {};

    const dr = guardSettings?.dailyReview;
    if (!guardSettings?.enabled || !dr?.enabled) return { blocked: false };
    if (exitKind === 'commit' && dr.commitGateEnabled === false) return { blocked: false };
    if (exitKind === 'stop' && dr.stopGateEnabled === false) return { blocked: false };
    if (hasEscapeHatch(String(lastUserPrompt || ''), '#skip-review')) return { blocked: false };

    const writes = Array.isArray(ledger?.writes) ? ledger.writes : [];
    const lastCommitAt = Number(ledger?.lastCommitAt || 0);
    const currentTurnWrites = exitKind === 'stop'
      ? writes.filter((w) => w.turnSeq === ledger.turnSeq)
      : writes.filter((w) => Number(w.ts || 0) > lastCommitAt);

    // Stop 出口仅对本轮有实质写入的会话生效，避免拿历史脏工作区误拦纯问答回合
    if (exitKind === 'stop') {
      const hasCurrentTurnWrite = Number(ledger?.lastSubstantiveWriteAt || 0) > 0 &&
        Number(ledger?.lastSubstantiveWriteTurnSeq || 0) === Number(ledger?.turnSeq || 0);
      if (!hasCurrentTurnWrite) return { blocked: false };
    }

    const gitMetrics = collectGitSubstantiveMetrics(cwd);
    const workspaceRoot = gitMetrics.repoRoot || cwd || '';

    // 汇总实质业务源码文件与行数：账本与 Git 变更交叉取并集/最大值
    const substantiveMap = new Map();
    const frontendSet = new Map();
    const hygieneSet = new Map();
    let ledgerLines = 0;

    const addFile = (p, estimatedLines = 0) => {
      const raw = String(p || '').trim();
      if (!raw) return;
      const abs = normalizePosix(
        isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)
          ? resolve(raw)
          : (workspaceRoot ? resolve(workspaceRoot, raw) : raw)
      );
      if (!abs) return;
      const key = toPathKey(abs);
      const classifiable = toClassifiablePath(abs, workspaceRoot);
      if (isSubstantiveCodePath(classifiable)) {
        const prev = substantiveMap.get(key) || { path: abs, lines: 0 };
        prev.lines += estimatedLines;
        substantiveMap.set(key, prev);
        ledgerLines += estimatedLines;
      }
      if (isFrontendUiPath(classifiable)) frontendSet.set(key, abs);
      if (HYGIENE_WATCH_RE.test(classifiable)) hygieneSet.set(key, abs);
    };

    const resolveToKey = (p) => {
      const raw = String(p || '').trim();
      if (!raw) return '';
      const abs = normalizePosix(
        isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)
          ? resolve(raw)
          : (workspaceRoot ? resolve(workspaceRoot, raw) : raw)
      );
      return abs ? toPathKey(abs) : '';
    };

    const hasTargetedCommitFiles = exitKind === 'commit' && Array.isArray(commitFiles) && commitFiles.length > 0;
    const commitKeySet = hasTargetedCommitFiles
      ? new Set(commitFiles.map(resolveToKey).filter(Boolean))
      : null;

    for (const w of currentTurnWrites) {
      if (commitKeySet && !commitKeySet.has(resolveToKey(w.path))) continue;
      addFile(w.path, Number(w.estimatedLines || 0));
    }

    if (hasTargetedCommitFiles) {
      for (const f of commitFiles) addFile(f, 0);
    }

    // commit 出口拿到本次提交文件清单时严格限定提交范围（避免无关脏工作区文件误拦小提交）；无清单时回退合并 Git 全量差异。
    // Stop 出口仅统计本轮实际改动文件，并用 git numstat 校准本轮文件行数。
    let totalLines = ledgerLines;
    if (exitKind === 'commit' && gitMetrics.isGitRepo && !hasTargetedCommitFiles) {
      for (const f of gitMetrics.substantiveFiles) {
        const key = toPathKey(f);
        if (!substantiveMap.has(key)) substantiveMap.set(key, { path: f, lines: 0 });
      }
      for (const f of gitMetrics.frontendFiles) frontendSet.set(toPathKey(f), f);
      for (const f of gitMetrics.hygieneCandidateFiles) hygieneSet.set(toPathKey(f), f);
      totalLines = Math.max(ledgerLines, gitMetrics.totalSubstantiveLines);
    } else if ((exitKind === 'stop' || hasTargetedCommitFiles) && gitMetrics.isGitRepo && substantiveMap.size > 0) {
      let gitScopedLines = 0;
      for (const [key] of substantiveMap.entries()) {
        gitScopedLines += Number(gitMetrics.fileLineCounts?.[key] || 0);
      }
      totalLines = Math.max(ledgerLines, gitScopedLines);
    }

    const substantiveFiles = Array.from(substantiveMap.values()).map((x) => x.path);

    const minFiles = Number(dr.minFiles || 3);
    const minLines = Number(dr.minLines || 60);
    const meetsThreshold = substantiveFiles.length >= minFiles || totalLines >= minLines;
    if (!meetsThreshold) {
      return {
        blocked: false,
        metrics: { files: substantiveFiles.length, lines: totalLines }
      };
    }

    // 核查最后一次实质源码写入之后是否已完成独立只读审查
    const lastWriteAt = Number(ledger?.lastSubstantiveWriteAt || 0);
    const lastReviewAt = Number(ledger?.lastReadOnlyReviewAt || 0);
    const hasFreshReview = lastReviewAt > 0 && lastReviewAt >= lastWriteAt;
    if (hasFreshReview) {
      return {
        blocked: false,
        metrics: { files: substantiveFiles.length, lines: totalLines, reviewed: true }
      };
    }

    const writeEpoch = Number(ledger?.writeEpoch || 0);
    const epochTag = writeEpoch > 0 ? `e${writeEpoch}` : `f${substantiveFiles.length}l${totalLines}`;
    const dedupeKey = `dailyReview::${exitKind}::${epochTag}`;
    const maxIntercepts = Number(dr.maxInterceptsPerBatch || 1);
    const prevCount = Number(ledger?.notified?.[dedupeKey]?.count || 0);
    if (prevCount >= maxIntercepts) {
      return { blocked: false };
    }

    const sampleNames = substantiveFiles.slice(0, 6).map((p) => basename(p)).join('、');
    const moreSuffix = substantiveFiles.length > 6 ? ` 等 ${substantiveFiles.length} 个文件` : '';
    const staleNotice = lastReviewAt > 0 && lastWriteAt > lastReviewAt
      ? '（上次审查后又修改了实质源码，既有审查已失效，需重新复核）'
      : '';

    const checklists = resolveWorkspaceChecklists(workspaceRoot);
    const principleDocs = workspaceRoot ? resolveRepoPrincipleDocPaths(workspaceRoot).map((d) => d.path) : [];
    const extraHints = summarizeUiAndHygieneHints({
      substantiveFiles,
      frontendFiles: Array.from(frontendSet.values()),
      hygieneFiles: Array.from(hygieneSet.values()),
      workspaceRoot,
      compatSettings,
      runtimePaths
    });

    const title = exitKind === 'commit'
      ? `【天工日常代码审查门禁·提交前拦截】本次改动涉及 ${substantiveFiles.length} 个实质文件（约 ${totalLines} 行：${sampleNames}${moreSuffix}），尚未完成最新改动后的独立只读审查${staleNotice}：`
      : `【天工日常代码审查门禁·收尾拦截】本轮改动涉及 ${substantiveFiles.length} 个实质文件（约 ${totalLines} 行：${sampleNames}${moreSuffix}），尚未完成最新改动后的独立只读审查${staleNotice}：`;

    const reasonLines = [
      title,
      buildHostReviewInstruction(host, runtimePaths),
      checklists.length > 0 ? `- 审查必对工作区自检清单：${checklists.join('、')}` : '',
      principleDocs.length > 0 ? `- 项目原则与威胁模型：${principleDocs.join('、')}（审规格取舍与安全边界时一并对照）` : '',
      ...extraHints,
      '- 反顺从偏置与两轮收敛：明确允许审查员在未发现真实缺陷时直接回复「无阻断缺陷 / 通过」（禁为凑数编造 Minor 或风格建议）；仅修复有客观证据（file:line + 可复现触发序列 + 运行时后果）的真实缺陷，最多 2 轮收敛（第 2 轮仅阻断 Critical / 真实回归 / 安全绕过）；主会话逐条核实修复并验证后再提交/收尾。如确需跳过，请在用户消息中附带 #skip-review。'
    ].filter(Boolean);

    return {
      blocked: true,
      dedupeKey,
      reason: redactCredentialText(reasonLines.join('\n')),
      metrics: { files: substantiveFiles.length, lines: totalLines }
    };
  } catch {
    return { blocked: false };
  }
}
