// 实时采样在图求值和计划锁之外完成。面板和 CLI 只读，只有当前根的 PreInvocation 可补确认。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  getSwarmChildren,
  isReviewWorkerName,
  isSwarmSystemRoleName,
  READ_ONLY_OR_SANDBOX_SUBAGENTS,
  readLatestGeneration,
  readQuotaSamples
} from './antigravity-db.mjs';
import { getPluginDataDir, loadSettings } from './settings.mjs';
import { resolveEffectiveSettings } from './project-policy.mjs';
import { computeBlueprintHash, getBlueprintSchedule, matchPathToScopes } from './blueprint.mjs';
import { readIncrementalReview, readVerificationRuns } from './blueprint-evidence.mjs';
import { readEngineeringExperience } from './engineering-experience.mjs';
import { observeEngineeringRecovery, readEngineeringRecovery } from './engineering-recovery.mjs';
import { readingWindow } from './engineering-brief.mjs';
import { dispatchBudget } from './engineering-policy.mjs';

const WARM_WORKER_MAX_CTX_TOKENS = 200000;
const WARM_WORKER_MAX_IDLE_MS = 45 * 60 * 1000;
const WARM_WORKER_SCAN_CAP = 16;
const NON_IMPL_WORKER_RE = /^(?:reviewer|final|visual|audit|recheck|verify|(?:light|l2)[-_]?review(?:er)?)(?:[-_]?\d+)?$/i;

function readIdleSubagentWorkers(conversationId, { appDataDir, activeAttemptOwners }) {
  const subagentsDir = join(getAntigravityRoot(appDataDir), 'brain', conversationId, '.system_generated', 'subagents');
  if (!existsSync(subagentsDir)) return [];
  const IDLE_STATES = new Set(['SUBAGENT_STATE_IDLE', 'SUBAGENT_STATE_WAITING', 'SUBAGENT_STATE_COMPLETED']);
  const candidates = [];
  for (const fn of readdirSync(subagentsDir)) {
    if (!fn.endsWith('.json')) continue;
    try {
      const full = join(subagentsDir, fn);
      const raw = readFileSyncWithRetry(full);
      const desc = JSON.parse(raw?.replace(/^\uFEFF/, '') || 'null');
      const sub = desc?.subagentDescriptor;
      if (!sub) continue;
      const typeLower = String(sub.typeName || '').trim().toLowerCase();
      if (!typeLower || typeLower === 'worker' || READ_ONLY_OR_SANDBOX_SUBAGENTS.has(typeLower)) continue;
      const roleName = String(sub.role || '').trim();
      if (!roleName || isSwarmSystemRoleName(roleName) || isReviewWorkerName(roleName) || NON_IMPL_WORKER_RE.test(roleName)) continue;
      const state = String(desc?.state || '').trim().toUpperCase();
      if (!IDLE_STATES.has(state)) continue;
      const cid = String(desc?.conversationId || desc?.id || fn.replace(/\.json$/i, '')).trim();
      if (!cid || activeAttemptOwners.has(roleName.toLowerCase())) continue;
      let modifiedMs = Number(desc?.updatedAt || desc?.lastModifiedMs || 0);
      if (!(modifiedMs > 0)) {
        try { modifiedMs = statSync(full).mtimeMs; } catch { modifiedMs = 0; }
      }
      candidates.push({ conversationId: cid, agentName: roleName, modifiedMs });
    } catch { /* 忽略损坏记录 */ }
  }
  // 先按最近活跃时间倒序排列，再按 roleName 去重与截断，防止旧记录遮蔽最新热子代理
  candidates.sort((a, b) => b.modifiedMs - a.modifiedMs);
  const results = [];
  const seen = new Set();
  for (const item of candidates) {
    const key = item.agentName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(item);
    if (results.length >= WARM_WORKER_SCAN_CAP) break;
  }
  return results;
}

function readWarmIdleWorkers(bp, { appDataDir, now = Date.now() } = {}) {
  if (!bp?.activeConversationId || !['swarm', 'hybrid', 'subagent'].includes(bp.orchestration)) return [];
  try {
    const attempts = Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : [];
    const activeAttemptOwners = new Set();
    for (const att of attempts) {
      if (!att || !['reserved', 'confirmed', 'unconfirmed_timeout'].includes(att.status)) continue;
      if (att.memberName) activeAttemptOwners.add(String(att.memberName).trim().toLowerCase());
      if (att.plannedOwner) activeAttemptOwners.add(String(att.plannedOwner).trim().toLowerCase());
    }
    const idleImpl = [];
    if (['swarm', 'hybrid'].includes(bp.orchestration)) {
      const swarm = getSwarmChildren(bp.activeConversationId, { appDataDir });
      idleImpl.push(...(swarm.activeWorkers || [])
        .filter(w => !w.isRunning && !w.killed && w.agentName &&
          !isSwarmSystemRoleName(w.agentName) &&
          !isReviewWorkerName(w.agentName) &&
          !NON_IMPL_WORKER_RE.test(w.agentName) &&
          !activeAttemptOwners.has(w.agentName.toLowerCase()))
        .slice(0, WARM_WORKER_SCAN_CAP));
    }
    if (['subagent', 'hybrid'].includes(bp.orchestration)) {
      const seenNames = new Set(idleImpl.map(w => w.agentName.toLowerCase()));
      for (const sub of readIdleSubagentWorkers(bp.activeConversationId, { appDataDir, activeAttemptOwners })) {
        if (!seenNames.has(sub.agentName.toLowerCase())) {
          seenNames.add(sub.agentName.toLowerCase());
          idleImpl.push(sub);
        }
      }
    }
    if (!idleImpl.length) return [];

    // 从蓝图历史交回记录反查每位空闲工程师最后承接的阶段、切片与写范围
    const sliceById = new Map();
    for (const p of (bp.phases || [])) {
      for (const w of (p.stages?.build?.waves || [])) {
        for (const s of (w.slices || [])) sliceById.set(s.id, { phaseId: p.id, slice: s });
      }
    }
    const lastByOwner = new Map();
    for (const att of attempts) {
      if (!att || !['implement', 'freeze'].includes(att.mode) || att.status !== 'handed_back') continue;
      const key = String(att.memberName || att.plannedOwner || '').trim().toLowerCase();
      if (!key) continue;
      const prev = lastByOwner.get(key);
      const ts = Number(att.endedAt || att.confirmedAt || att.requestedAt || 0);
      if (!prev || ts >= prev.ts) {
        const meta = sliceById.get(att.sliceId);
        lastByOwner.set(key, {
          ts,
          phaseId: att.phaseId || meta?.phaseId || '',
          sliceId: att.sliceId || '',
          writeScopes: Array.isArray(meta?.slice?.writeScopes) ? meta.slice.writeScopes : [],
          model: String(att.model || '').trim().toLowerCase()
        });
      }
    }

    const warm = [];
    for (const worker of idleImpl) {
      if (worker.modifiedMs > 0 && now - worker.modifiedMs > WARM_WORKER_MAX_IDLE_MS) continue;
      const gen = readLatestGeneration(worker.conversationId, { appDataDir });
      const ctxTokens = Number(gen?.ctxTokens || 0);
      if (!(ctxTokens > 0 && ctxTokens < WARM_WORKER_MAX_CTX_TOKENS)) continue;
      const last = lastByOwner.get(worker.agentName.toLowerCase()) || null;
      const model = String(gen?.normalizedModel || last?.model || '').trim().toLowerCase();
      warm.push({
        name: worker.agentName,
        model,
        ctxTokens,
        lastPhaseId: last?.phaseId || '',
        lastSliceId: last?.sliceId || '',
        lastWriteScopes: last?.writeScopes || []
      });
    }
    return warm;
  } catch {
    return [];
  }
}

export function dispatchInputs(bp, ctx = {}) {
  if (bp?.kind !== 'engineering' || bp.version !== 3) return undefined;
  try {
    const dataDir = getPluginDataDir(ctx.dataDir);
    const { appDataDir, now = Date.now(), quotaSamplesPath } = ctx;
    const settings = ctx.settings || resolveEffectiveSettings(loadSettings({ dataDir }), bp.workspaceRoot, { dataDir, now });
    const qg = settings.modules.quotaGuard;
    if (!settings.enabled || !qg.enabled) return undefined;
    const experience = readEngineeringExperience(bp, { dataDir, now, settings });
    const tokens = qg.sessionCycle?.enabled && bp.activeConversationId
      ? readLatestGeneration(bp.activeConversationId, { appDataDir })?.ctxTokens : null;
    const quota = Object.hasOwn(ctx,'quotaSnapshot') ? ctx.quotaSnapshot : qg.quota?.enabled ?
      readQuotaSamples({ dataDir, appDataDir, quotaSamplesPath, now, freshnessMinutes: qg.quota.freshnessMinutes, forProtection: true }) : null;
    const warmWorkers = Array.isArray(ctx.warmWorkers)
      ? ctx.warmWorkers
      : readWarmIdleWorkers(bp, { appDataDir, now });
    return { qg, tokens, quota, experience, warmWorkers, now };
  } catch { return undefined; }
}

export function liveSchedule(bp, ctx, { observe = false, review = false, inspectRecovery = true } = {}) {
  const inputs = dispatchInputs(bp, ctx);
  const runs = inputs && (review || bp.verification?.length) && readVerificationRuns(bp, { ...ctx, includeWorkers: review });
  if (runs) inputs.testRuns = runs;
  let schedule = getBlueprintSchedule(bp, inputs);
  if (!inputs || !schedule.report) return schedule;
  const options = { ...ctx, dataDir: getPluginDataDir(ctx.dataDir), now: inputs.now };
  if (inspectRecovery && !schedule.globalBlockReason) {
    const quotaBlocked = schedule.policy?.quotaCap === 0;
    const recovery = observe && !ctx.dryRun && !quotaBlocked
      ? observeEngineeringRecovery(bp, schedule, options)
      : readEngineeringRecovery(bp, schedule, { ...options, quotaBlocked });
    if (recovery.changed) return { refresh: true };
    if (recovery.items.length) schedule = getBlueprintSchedule(bp, { ...inputs, recovery });
    schedule.recovery = recovery;
  }
  if (review && bp.approvalHash && bp.approvalHash === computeBlueprintHash(bp)) {
    schedule.review = readIncrementalReview(bp, { ...options, match: matchPathToScopes });
  }
  if (runs) {
    schedule.tests = runs.items;
    schedule.report.lines.push(...runs.lines.slice(0, 8));
  }
  schedule.experience = inputs.experience?.lines || [];
  schedule.reading = readingWindow(bp, schedule, schedule.activePhaseIds[0]);
  return schedule;
}

// 锁内只复算本轮的可用名额。额度硬闸、真实成员身份和写入授权仍由原守卫独立复查。
export function capacityError(bp, schedule, inputs, claims) {
  if (!inputs || !claims.length) return '';
  const count = claims.filter(c => c.mode === 'implement' || c.mode === 'freeze').length;
  if (!count) return '';
  const cap = dispatchBudget(bp, schedule, inputs);
  if (cap.finishId && claims.some(c => c.mode !== 'repair' && c.slice.id !== cap.finishId)) {
    return '本轮最多新增 0 路其他阶段实施；只补在途阶段最后一路 ' + cap.finishId + '。';
  }
  if (cap.limit === 6 || count <= cap.available) return '';
  return `本轮最多新增 ${cap.available} 路实施（${cap.reasons.join('、')}，已有 ${cap.running} 路在途）。未预占，请按 status 的批次补位，收回写权或预算恢复后重算。`;
}
