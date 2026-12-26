/**
 * 天工（TianGong）蓝图外部调度驱动器（Sidecar Supervisor）
 *
 * 核心原则（严格停旧再启新，绝不猜死活）：
 * 1. 只响应唯一一种自动状态：bp.runtime.cycle.state === 'awaiting_fresh_session'
 *    （即旧主调度会话已在水位/压缩边界主动收口、释放租约并正常退出）
 * 2. 绝不对低配额、旧会话崩溃/被关闭、人工 paused、blocked 或 hard_stopped 自动拉起；
 *    若巡检时发现已触及低配额，则将蓝图平稳切为 paused（pauseReason = 'low_quota'）等人恢复
 * 3. 拉起前必须经 HostSessionDriver 客观核验旧会话彻底 idle 且无在途业务 worker/子会话，
 *    确保场上严格 0 个活跃调度会话后再拉起新会话，彻底消灭双主并发
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import {
  completeBlueprintCycleSpawn,
  failBlueprintCycleSpawn,
  getBlueprintRepairDigest,
  getBlueprintSchedule,
  pauseBlueprintForSupervisor,
  readBlueprint,
  reserveBlueprintCycleSpawn
} from './blueprint.mjs';
import { getBlueprintReviewScope, hasLandedPhase, isAtFinalOnlyGateBoundary } from './blueprint-graph.mjs';
import { listActiveBlueprints, unregisterActiveBlueprint } from './blueprint-registry.mjs';
import { recoveryBrief } from './engineering-brief.mjs';
import { appendEvent } from './events.mjs';
import { createAntigravitySessionDriver } from './host-session-driver.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { formatRepairDigestLines } from './repair-convergence.mjs';
import { REPO_REL } from './repo-tiangong.mjs';
import { checkQuotaBlockedForCycle, computeBlueprintWorkset } from './session-health.mjs';
import { loadSettings } from './settings.mjs';

const DEFAULT_POLL_MS = 10_000;
const MAX_CONSECUTIVE_SPAWN_FAILURES = 3;

function normalizeSlashPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

export function resolveBlueprintCliPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const bundled = join(here, 'blueprint-cli.mjs');
    if (existsSync(bundled)) return normalizeSlashPath(bundled);
    const repoDist = resolve(here, '../../dist/blueprint-cli.mjs');
    if (existsSync(repoDist)) return normalizeSlashPath(repoDist);
  } catch {
    // 回退默认插件安装路径
  }
  return normalizeSlashPath(join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'blueprint-cli.mjs'));
}

/**
 * 组装确定性冷启动引导词（完全基于蓝图客观事实与宪章路径，绝不依赖旧会话临时口述总结）
 * 严格遵循 Prompt Cache 友好的 stable-first 顺序：固定锚点与执行要求在前，动态工作集与返修排障摘要在后。
 */
export function buildFreshSessionPrompt(bp, { cliPath = '', dataDir, now, privateAuditsBySlice } = {}) {
  const ws = normalizeSlashPath(bp.workspaceRoot || '');
  const resolvedCli = normalizeSlashPath(cliPath || resolveBlueprintCliPath());
  const nextCycle = Number(bp.runtime?.cycle?.cycleCount || 0) + 1;
  const boardRel = normalizeSlashPath(bp.boardFile || REPO_REL.board);
  const bpRel = normalizeSlashPath(REPO_REL.blueprint);

  const schedule = getBlueprintSchedule(bp);
  const workset = computeBlueprintWorkset(bp, { dataDir, now, privateAuditsBySlice });
  const repairDigest = workset.repairDigest || getBlueprintRepairDigest(bp, { dataDir, now, privateAuditsBySlice });
  const repairDigestLines = Array.isArray(workset.repairDigestLines)
    ? workset.repairDigestLines
    : formatRepairDigestLines(repairDigest);
  const nextPhase = (bp.phases || []).find((p) => !hasLandedPhase(bp, p));
  const nextPhaseLabel = nextPhase ? `${nextPhase.id}（${nextPhase.title}）` : '剩余未落地阶段';
  const projectTitle = bp.projectTitle || bp.goal || '未命名工程';
  const orchestration = bp.orchestration || 'subagent';
  const reviewScope = getBlueprintReviewScope(bp);
  const atFinalGate = isAtFinalOnlyGateBoundary(bp);
  const flowLines = (nextPhase?.stages?.verify?.flows || [])
    .filter(Boolean)
    .map((f) => `${f.id}[${f.kind}/${f.role}${f.persistCheck ? '/persist' : ''}${f.note ? `·${f.note}` : ''}]`);

  const lines = [
    `【天工自动换脑续跑 · 第 ${nextCycle} 轮】项目「${projectTitle}」`,
    `- 工作区：${ws}`,
    `- 工程蓝图（唯一真相）：${bpRel}`,
    `- 交接看板：${boardRel}`,
    `- 编排与评审：orchestration=${orchestration} | reviewScope=${reviewScope}`,
    ...(bp.nonGoals?.length ? [`- 禁止越界：${bp.nonGoals.join('；')}`] : []),
    '',
    '【执行要求】',
    `1. 首轮先执行 \`node "${resolvedCli}" status --workspace "${ws}" --compact\` 核对客观待办、待复核、待修与就绪批次；`,
    `2. 主规划者严格遵守零业务代码写锁，所有编码与独立审查均按当前编排模式（${orchestration === 'subagent' ? 'invoke_subagent / send_message' : orchestration === 'swarm' ? 'swarm.add / post_message' : 'swarm / invoke_subagent'}）派给对应工程师/审查员完成；`,
    '3. 复用已核实且未失效的验收证据，严禁按旧对话印象或提交记录直接推断完工；',
    `4. 若后续再次触达上下文水位或压缩红线，收口当前波次后执行 \`node "${resolvedCli}" yield --workspace "${ws}"\` 释放租约并直接结束本轮，由天工 Sidecar 在确认空闲后自动拉起下一轮干净会话；`,
    '5. 读完蓝图与必要宪章后直接按就绪批次推进，无需复述计划，无需等待人工确认。',
    '',
    '【必读与客观工作集】',
    `- 下一焦点阶段：${nextPhaseLabel}${atFinalGate ? '（已全片验收，当前焦点：全工程聚合终审与分层实机 E2E）' : ''}`,
    `- 换脑触发原因：${bp.runtime?.cycle?.lastYieldReason || 'watermark'}`,
    ...(flowLines.length ? [`- 分层实机业务流（verify.flows）：${flowLines.join('；')}`] : []),
    ...recoveryBrief(bp, schedule, workset, nextPhase?.id || '', undefined, {
      dataDir,
      now,
      privateAuditsBySlice,
      includeRepairDigest: false,
      includeNonGoals: false
    }),
    ...(repairDigestLines.length ? ['', ...repairDigestLines] : [])
  ];

  return redactCredentialText(lines.join('\n'));
}

/**
 * 单拍巡检：扫描活跃登记表，仅对处于 awaiting_fresh_session 的工程执行停旧启新
 */
export async function runBlueprintSupervisorTick({
  dataDir,
  appDataDir,
  quotaSamplesPath,
  settings,
  env = process.env,
  driver = null,
  now: explicitNow,
  cliPath = '',
  onStateChanged = null
} = {}) {
  const now = Number.isFinite(explicitNow) ? explicitNow : Date.now();
  const resolveDoneNow = () => (Number.isFinite(explicitNow) ? explicitNow : Date.now());
  const resolvedSettings = settings || loadSettings({ dataDir });
  const qg = resolvedSettings?.modules?.quotaGuard;
  const sc = qg?.sessionCycle;
  if (!resolvedSettings?.enabled || !qg?.enabled || !sc?.enabled) {
    return { checked: 0, spawned: [], skipped: [], paused: [], hardStopped: [], failed: [] };
  }

  const activeDriver = driver || createAntigravitySessionDriver({ env, appDataDir, dataDir });
  const records = listActiveBlueprints({ dataDir });
  const result = { checked: records.length, spawned: [], skipped: [], paused: [], hardStopped: [], failed: [] };

  const cooldownMs = Math.max(5, Number(sc.spawnCooldownSec || 30)) * 1000;
  const maxCycles = Math.max(1, Number(sc.maxCycles || 12));
  const maxStagnant = Math.max(1, Number(sc.maxStagnantCycles || 2));

  for (const rec of records) {
    if (!rec.blueprintPath || !existsSync(rec.blueprintPath)) {
      unregisterActiveBlueprint(rec.workspaceRoot, { dataDir });
      continue;
    }

    const bp = readBlueprint(rec.blueprintPath);
    if (!bp) {
      // 文件存在但本次并发读写导致瞬态读取失败，绝不永久摘除活跃登记
      result.skipped.push({ blueprintId: rec.blueprintId || rec.key, reason: 'transient_read_error' });
      continue;
    }
    if (bp.kind !== 'engineering' || ['completed', 'abandoned'].includes(bp.status)) {
      unregisterActiveBlueprint(rec.workspaceRoot, { dataDir });
      continue;
    }
    const bpDisplayTitle = bp.projectTitle || bp.goal || bp.id;

    const cycle = bp.runtime?.cycle || {};
    if (bp.paused || !['ready', 'executing'].includes(bp.status) || cycle.state !== 'awaiting_fresh_session') {
      continue;
    }

    // 1. 冷却时间与在途防重检查
    if (cycle.spawning?.nonce && now - Number(cycle.spawning.startedAt || 0) < cooldownMs * 2) {
      result.skipped.push({ blueprintId: bp.id, reason: 'spawning_in_flight' });
      continue;
    }
    const lastAttempt = Number(cycle.lastSpawnAttemptAt || 0);
    if (!cycle.spawning?.nonce && lastAttempt > 0 && now - lastAttempt < cooldownMs) {
      result.skipped.push({ blueprintId: bp.id, reason: 'cooldown' });
      continue;
    }

    // 1.5 前次拉起在落盘前中断（spawning 超期）：严禁生成新 nonce 二次 CreateConversation；仅按原 uniqueTag 只读核查或转 blocked
    if (cycle.spawning?.nonce && now - Number(cycle.spawning.startedAt || 0) >= cooldownMs * 2) {
      const stale = cycle.spawning;
      const staleTag = stale.uniqueTag || `tg-cycle-${bp.id.slice(0, 12)}-${stale.nonce}`;
      const recovered = typeof activeDriver.probeSpawnedByTag === 'function'
        ? await activeDriver.probeSpawnedByTag({ uniqueTag: staleTag, projectId: bp.runtime?.projectId || rec.projectId || '' })
        : { ok: false, found: false, conversationId: '' };
      const postRecoverNow = resolveDoneNow();
      if (recovered?.ok && recovered.found && recovered.conversationId) {
        const done = completeBlueprintCycleSpawn(rec.blueprintPath, {
          nonce: stale.nonce,
          newConversationId: recovered.conversationId,
          dataDir,
          now: postRecoverNow
        });
        if (done.ok) {
          appendEvent({
            ts: postRecoverNow,
            event: 'Sidecar',
            rule: 'blueprint_session_cycled',
            action: 'spawn',
            conversationId: recovered.conversationId,
            target: `${bpDisplayTitle} (恢复认领)`,
            reason: `前次拉起落盘前中断，已按原唯一标签 ${staleTag} 核实并绑定新会话 ${recovered.conversationId}`
          }, { dataDir });
          result.spawned.push({
            blueprintId: bp.id,
            previousConversationId: String(cycle.yieldedFromConversationId || '').trim(),
            newConversationId: recovered.conversationId,
            recoveredFromStaleSpawn: true,
            cycleCount: Number(bp.runtime?.cycle?.cycleCount || 0) + 1
          });
          onStateChanged?.({ type: 'spawned', blueprintId: bp.id, workspaceRoot: bp.workspaceRoot, conversationId: recovered.conversationId });
        } else {
          appendEvent({
            ts: postRecoverNow,
            event: 'Sidecar',
            rule: 'blueprint_cycle_orphan_spawn',
            action: 'warn',
            conversationId: recovered.conversationId,
            target: bpDisplayTitle,
            reason: `恢复认领会话 ${recovered.conversationId} 写入租约失败（${done.code || 'COMPLETE_FAILED'}），请人工核查`
          }, { dataDir });
          result.failed.push({ blueprintId: bp.id, code: done.code || 'COMPLETE_FAILED', orphanConversationId: recovered.conversationId });
          onStateChanged?.({ type: 'failed', blueprintId: bp.id, workspaceRoot: bp.workspaceRoot, code: done.code || 'COMPLETE_FAILED', orphanConversationId: recovered.conversationId });
        }
      } else {
        const failRes = failBlueprintCycleSpawn(rec.blueprintPath, {
          nonce: stale.nonce,
          unconfirmed: true,
          code: 'SPAWN_INTERRUPTED_UNCONFIRMED',
          message: `前次拉起请求（${staleTag}）落盘前中断且未能回查到唯一会话，已置 blocked 严禁二次创建`,
          maxFailures: MAX_CONSECUTIVE_SPAWN_FAILURES,
          dataDir,
          now: postRecoverNow
        });
        appendEvent({
          ts: postRecoverNow,
          event: 'Sidecar',
          rule: 'blueprint_cycle_spawn_unconfirmed',
          action: 'block',
          conversationId: String(cycle.yieldedFromConversationId || '').trim(),
          target: bpDisplayTitle,
          reason: `前次拉起在落盘前中断（${staleTag}），结果未确认，已转 blocked 严禁二次创建`
        }, { dataDir });
        result.failed.push({ blueprintId: bp.id, code: 'SPAWN_INTERRUPTED_UNCONFIRMED', unconfirmed: true, nextState: failRes.nextState || 'blocked' });
        onStateChanged?.({ type: 'failed', blueprintId: bp.id, workspaceRoot: bp.workspaceRoot, code: 'SPAWN_INTERRUPTED_UNCONFIRMED', unconfirmed: true });
      }
      continue;
    }

    // 2. 硬停熔断复核（无进展连续超限或达最大轮换次数）
    if (Number(cycle.noProgressCycles || 0) >= maxStagnant || Number(cycle.cycleCount || 0) >= maxCycles) {
      const hardReason = Number(cycle.noProgressCycles || 0) >= maxStagnant
        ? `连续 ${cycle.noProgressCycles} 轮换脑无新增客观验收成果（上限 ${maxStagnant}）`
        : `已达自动换脑次数上限（${cycle.cycleCount}/${maxCycles} 轮）`;
      pauseBlueprintForSupervisor(rec.blueprintPath, {
        cycleState: 'hard_stopped',
        reason: hardReason,
        dataDir,
        now
      });
      appendEvent({
        ts: now,
        event: 'Sidecar',
        rule: 'blueprint_cycle_hard_stopped',
        action: 'block',
        conversationId: cycle.yieldedFromConversationId || '',
        target: bpDisplayTitle,
        reason: hardReason
      }, { dataDir });
      result.hardStopped.push({ blueprintId: bp.id, reason: hardReason });
      onStateChanged?.({ type: 'hard_stopped', blueprintId: bp.id, workspaceRoot: bp.workspaceRoot, reason: hardReason });
      continue;
    }

    // 3. 低配额不自动拉起：一旦命中低配额，平稳切回 paused 等人恢复
    const quotaGate = checkQuotaBlockedForCycle(resolvedSettings, { quotaSamplesPath, dataDir, appDataDir, now });
    if (quotaGate.blocked) {
      pauseBlueprintForSupervisor(rec.blueprintPath, {
        cycleState: 'paused',
        reason: `low_quota:${quotaGate.reason}`,
        dataDir,
        now
      });
      appendEvent({
        ts: now,
        event: 'Sidecar',
        rule: 'blueprint_cycle_paused_low_quota',
        action: 'pause',
        conversationId: cycle.yieldedFromConversationId || '',
        target: bpDisplayTitle,
        reason: `触及低配额保护线，停止自动拉起新会话：${quotaGate.reason}`
      }, { dataDir });
      result.paused.push({ blueprintId: bp.id, reason: 'low_quota' });
      onStateChanged?.({ type: 'paused', blueprintId: bp.id, workspaceRoot: bp.workspaceRoot, reason: 'low_quota' });
      continue;
    }

    // 4. 严格核验旧主调度会话已彻底 idle 且无在途业务 worker/子会话（DB 不可读或行缺失一律 Fail-Closed 跳过）
    const prevConvId = String(cycle.yieldedFromConversationId || '').trim();
    if (prevConvId) {
      const health = activeDriver.getSessionHealth(prevConvId, { now });
      if (health.checked === false || health.exists === false) {
        result.skipped.push({ blueprintId: bp.id, reason: 'previous_session_unverified' });
        continue;
      }
      if (!health.isIdle) {
        result.skipped.push({ blueprintId: bp.id, reason: 'previous_session_still_running' });
        continue;
      }
      const children = activeDriver.listActiveChildren(prevConvId);
      if (children.unknown || children.activeWorkers.length > 0 || children.activeSubsessions.length > 0) {
        result.skipped.push({ blueprintId: bp.id, reason: 'previous_children_active' });
        continue;
      }
    }

    // 5. 原子预占本轮拉起权（生成唯一防重 tag/nonce 并落盘持久化）
    const reserve = reserveBlueprintCycleSpawn(rec.blueprintPath, { now, cooldownMs });
    if (!reserve.ok) {
      result.skipped.push({ blueprintId: bp.id, reason: reserve.code || 'reserve_skipped' });
      continue;
    }

    const freshBp = reserve.blueprint;
    const freshTitle = freshBp.projectTitle || freshBp.goal || freshBp.id;
    const uniqueTag = reserve.uniqueTag || `tg-cycle-${freshBp.id.slice(0, 12)}-${reserve.nonce}`;
    const prompt = buildFreshSessionPrompt(freshBp, { cliPath, dataDir, now });
    const nextNum = Number(freshBp.runtime?.cycle?.cycleCount || 0) + 1;
    const title = `${freshBp.projectTitle || freshBp.goal || '天工工程'} [续跑#${nextNum}]`;

    // 6. 调用宿主驱动单次创建新会话
    const spawnRes = await activeDriver.spawnSession({
      workspaceRoot: freshBp.workspaceRoot,
      projectId: freshBp.runtime?.projectId || rec.projectId || '',
      model: freshBp.runtime?.model || rec.model || '',
      title,
      prompt,
      tags: ['tiangong-blueprint', `bp:${freshBp.id}`],
      uniqueTag
    });
    const postSpawnNow = resolveDoneNow();

    if (spawnRes.ok && spawnRes.conversationId) {
      const done = completeBlueprintCycleSpawn(rec.blueprintPath, {
        nonce: reserve.nonce,
        newConversationId: spawnRes.conversationId,
        dataDir,
        now: postSpawnNow
      });
      if (done.ok) {
        appendEvent({
          ts: postSpawnNow,
          event: 'Sidecar',
          rule: 'blueprint_session_cycled',
          action: 'spawn',
          conversationId: spawnRes.conversationId,
          target: `${freshTitle} (#${nextNum})`,
          reason: `旧会话 ${prevConvId || 'unknown'} 已彻底空闲，已自动拉起新干净会话 ${spawnRes.conversationId}`
        }, { dataDir });
        result.spawned.push({
          blueprintId: freshBp.id,
          previousConversationId: prevConvId,
          newConversationId: spawnRes.conversationId,
          cycleCount: nextNum
        });
        onStateChanged?.({
          type: 'spawned',
          blueprintId: freshBp.id,
          workspaceRoot: freshBp.workspaceRoot,
          conversationId: spawnRes.conversationId,
          cycleCount: nextNum
        });
      } else {
        appendEvent({
          ts: postSpawnNow,
          event: 'Sidecar',
          rule: 'blueprint_cycle_orphan_spawn',
          action: 'warn',
          conversationId: spawnRes.conversationId,
          target: `${freshTitle} (#${nextNum})`,
          reason: `新会话 ${spawnRes.conversationId} 已在宿主侧创建，但写入蓝图租约失败（${done.code || 'COMPLETE_FAILED'}），请人工核查回收`
        }, { dataDir });
        result.failed.push({
          blueprintId: freshBp.id,
          code: done.code || 'COMPLETE_FAILED',
          orphanConversationId: spawnRes.conversationId
        });
        onStateChanged?.({
          type: 'failed',
          blueprintId: freshBp.id,
          workspaceRoot: freshBp.workspaceRoot,
          code: done.code || 'COMPLETE_FAILED',
          orphanConversationId: spawnRes.conversationId
        });
      }
      continue;
    }

    // 7. 失败处理：区分结果不明（立刻转 blocked 严禁重试）与明确拒收（累计 3 次转 paused）
    const failRes = failBlueprintCycleSpawn(rec.blueprintPath, {
      nonce: reserve.nonce,
      unconfirmed: Boolean(spawnRes.unconfirmed),
      code: spawnRes.code || 'SPAWN_FAILED',
      message: spawnRes.message || '自动拉起新会话失败',
      maxFailures: MAX_CONSECUTIVE_SPAWN_FAILURES,
      dataDir,
      now: postSpawnNow
    });
    appendEvent({
      ts: postSpawnNow,
      event: 'Sidecar',
      rule: spawnRes.unconfirmed ? 'blueprint_cycle_spawn_unconfirmed' : 'blueprint_cycle_spawn_failed',
      action: spawnRes.unconfirmed ? 'block' : 'warn',
      conversationId: prevConvId,
      target: freshTitle,
      reason: `${spawnRes.code || 'SPAWN_FAILED'}: ${spawnRes.message || ''}`
    }, { dataDir });
    result.failed.push({
      blueprintId: freshBp.id,
      code: spawnRes.code || 'SPAWN_FAILED',
      unconfirmed: Boolean(spawnRes.unconfirmed),
      nextState: failRes.nextState || ''
    });
    onStateChanged?.({
      type: 'failed',
      blueprintId: freshBp.id,
      workspaceRoot: freshBp.workspaceRoot,
      code: spawnRes.code || 'SPAWN_FAILED',
      unconfirmed: Boolean(spawnRes.unconfirmed)
    });
  }

  return result;
}

/**
 * 在 Sidecar 进程中启动常驻蓝图换脑巡检器（防重入、timer 全部 .unref()）
 */
export function startBlueprintSupervisor({
  dataDir,
  appDataDir,
  quotaSamplesPath,
  getSettings,
  env = process.env,
  driver = null,
  pollMs = DEFAULT_POLL_MS,
  onStateChanged = null
} = {}) {
  let stopped = false;
  let running = false;
  const intervalMs = Math.max(1000, Number(pollMs) || DEFAULT_POLL_MS);

  const tick = async () => {
    if (stopped || running) return null;
    running = true;
    try {
      const settings = typeof getSettings === 'function' ? getSettings() : loadSettings({ dataDir });
      return await runBlueprintSupervisorTick({
        dataDir,
        appDataDir,
        quotaSamplesPath,
        settings,
        env,
        driver,
        onStateChanged
      });
    } catch {
      return null;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}
