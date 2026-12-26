/**
 * 天工跨宿主实机流程验证兜底门禁内核（Stop Hook）
 * - 弥补修改实质源码后止步于「构建/单测通过」却未走真实入口验证的短板
 * - 支持识别真实入口命令 / 浏览器实测工具 / 完整 4 项降级风险披露文本
 * - 严格按 writeEpoch 锚定去重 + stop_hook_active 防死循环，全链路 Fail-Open
 */

import { basename } from 'node:path';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { resolveNearestVerifySkillPaths } from '../core/repo-tiangong.mjs';
import { loadTestTiers } from '../core/test-tiers.mjs';
import { hasEscapeHatch } from '../modules/quota-guard/escape-hatch.mjs';

const DEGRADED_HEADING_RE = /(?:降级验证|高危风险说明|受限诚实降级|无法真测|未能实机验证)/i;
const DIM1_LEVEL_RE = /(?:验证层级|实际验证层级|替身范围|内存替身|Mock\s*替身|仅编译|仅执行.*(?:单测|构建))/i;
const DIM2_UNEXECUTED_RE = /(?:未执行路径|仅编译未执行|未实跑路径|未覆盖路径|跳过.*路径|无法实跑)/i;
const DIM3_RUNTIME_RISK_RE = /(?:真跑高危|高危点|运行时风险|编译通过但.*风险)/i;
const DIM4_UNLOCK_RE = /(?:解锁真测|真测前置条件|前置条件|后续真测条件)/i;

/**
 * 判断助手最终回复是否已诚实完整披露「受限降级验证 4 项要素」
 * - 需同时包含明确降级验证声明头且完整覆盖全部 4 项要素，防止泛化托词绕过
 */
export function hasCompleteDegradedDisclosure(assistantText) {
  const text = String(assistantText || '');
  if (text.length < 80) return false;
  if (!DEGRADED_HEADING_RE.test(text)) return false;

  return (
    DIM1_LEVEL_RE.test(text) &&
    DIM2_UNEXECUTED_RE.test(text) &&
    DIM3_RUNTIME_RISK_RE.test(text) &&
    DIM4_UNLOCK_RE.test(text)
  );
}

/**
 * 评估实机流程验证 Stop 兜底门禁
 * @param {{
 *   host: string,
 *   lastUserPrompt: string,
 *   lastAssistantMessage?: string,
 *   ledger: object,
 *   guardSettings: object
 * }} input
 * @returns {{ blocked: boolean, reason?: string, dedupeKey?: string }}
 */
export function evaluatePortableLiveVerification(input) {
  try {
    const {
      host,
      cwd,
      lastUserPrompt,
      lastAssistantMessage,
      ledger,
      guardSettings
    } = input || {};

    const lv = guardSettings?.liveVerification;
    if (!guardSettings?.enabled || !lv?.enabled || lv.stopGateEnabled === false) {
      return { blocked: false };
    }
    if (hasEscapeHatch(String(lastUserPrompt || ''), '#skip-verify')) {
      return { blocked: false };
    }

    const lastWriteAt = Number(ledger?.lastSubstantiveWriteAt || 0);
    const lastWriteTurn = Number(ledger?.lastSubstantiveWriteTurnSeq || 0);
    const currentTurn = Number(ledger?.turnSeq || 0);
    if (lastWriteAt <= 0 || lastWriteTurn !== currentTurn) {
      return { blocked: false };
    }

    // 1. 最后一次实质写入之后已跑过真实入口 / 浏览器实机验证 -> 直接放行
    const lastLiveAt = Number(ledger?.lastLiveVerifyAt || 0);
    if (lastLiveAt >= lastWriteAt) {
      return { blocked: false };
    }

    // 2. 回复中已给出完整的 4 项受限降级风险披露 -> 诚实降级放行
    if (hasCompleteDegradedDisclosure(lastAssistantMessage)) {
      return { blocked: false };
    }

    const writeEpoch = Number(ledger?.writeEpoch || 0);
    const dedupeKey = `liveVerify::stop::e${writeEpoch}`;
    if (Number(ledger?.notified?.[dedupeKey]?.count || 0) >= 1) {
      return { blocked: false };
    }

    const turnWrites = (Array.isArray(ledger?.writes) ? ledger.writes : [])
      .filter((w) => w.turnSeq === currentTurn && w.substantive);
    const uniqueFiles = Array.from(new Set(turnWrites.map((w) => basename(String(w.path || ''))))).filter(Boolean);
    const fileLabel = uniqueFiles.slice(0, 5).join('、') + (uniqueFiles.length > 5 ? ` 等 ${uniqueFiles.length} 个文件` : '');

    const hasSecondaryAfterWrite = Number(ledger?.lastSecondaryVerifyAt || 0) >= lastWriteAt;
    const hasBuildUnitAfterWrite = Number(ledger?.lastBuildOrUnitAt || 0) >= lastWriteAt;

    const gapHeadline = hasSecondaryAfterWrite
      ? '检测到本轮修改实质代码后仅执行了临时/次级验证脚本，尚未从项目真实入口完成实机验证。'
      : (hasBuildUnitAfterWrite
        ? '检测到本轮修改实质代码后仅执行了构建或单元测试，尚未从项目真实入口完成实机验证（构测或替身 ≠ 实机生效）。'
        : '检测到本轮修改实质代码后尚未执行最后一次改动后的真实入口实机验证。');

    const browserHint = host === 'codex'
      ? '（前端改动优先用内置 @browser 打开本地服务实测，后端/CLI 用真实入口命令与真实数据核验输出）'
      : '（前端改动优先用 Playwright / 浏览器打开本地服务实测，后端/CLI 用真实入口命令与真实数据核验输出）';

    const projectGuideLines = [];
    if (cwd) {
      try {
        const writtenPaths = turnWrites.map((w) => String(w.path || '')).filter(Boolean);
        const verifySkills = resolveNearestVerifySkillPaths(cwd, writtenPaths).map((x) => x.path);
        if (verifySkills.length > 0) {
          projectGuideLines.push(`- 项目实机验证技能：${verifySkills.join('、')}（请优先按其中声明的真实入口与对抗边界清单实跑验证）。`);
        }
      } catch {
        // Fail-Open
      }
      try {
        const loaded = loadTestTiers(cwd);
        const t3 = loaded?.valid ? loaded.config?.tiers?.t3 : null;
        const entries = Array.isArray(t3?.entryPoints) ? t3.entryPoints.slice(0, 3) : [];
        const note = String(t3?.note || '').trim();
        if (entries.length > 0 || note) {
          const srcLabel = loaded.rel || 'test-tiers.json';
          const entryPart = entries.length > 0 ? entries.join(' ； ') : '';
          const notePart = note ? (entryPart ? `（${note}）` : note) : '';
          projectGuideLines.push(`- 项目声明的真实入口（${srcLabel} · t3）：${entryPart}${notePart}`);
        }
      } catch {
        // Fail-Open
      }
    }

    const reason = [
      `【天工实机流程验证门禁】${gapHeadline}`,
      fileLabel ? `- 本轮实质改动：${fileLabel}` : '',
      `- 请优先从真实入口走通主链路并核验输出与日志${browserHint}；同时顺手对改动点做异常输入、中途中断、重复触发或关闭开关等对抗边界试错，并如实报告执行的命令与实际输出。`,
      ...projectGuideLines,
      '- 若确因缺少外部依赖/凭据/硬件无法真测，严禁包装为「端到端实测通过」，须单列「降级验证与高危风险说明」写清 4 项：① 实际验证层级与替身范围；② 仅编译未执行路径；③ 编译通过但真跑高危点（ORM/SQL、事务锁、序列化/路由、DI/配置、并发/协议）；④ 解锁真测前置条件（单次跳过可附 #skip-verify）。'
    ].filter(Boolean).join('\n');

    return {
      blocked: true,
      dedupeKey,
      reason: redactCredentialText(reason)
    };
  } catch {
    return { blocked: false };
  }
}
