/**
 * Quota Guard - Swarm 5 段式全链路蓝图门禁（PreToolUse 前置闸 + Stop 闭环闸 + 路径解析）
 *
 * 护栏与防误伤机制：
 * 1. 仅对顶层主会话生效（子会话 / monitor / narrator 自动豁免）
 * 2. 无工作区路径且无绑定时 Fail-Open 放行，兼容非工作区环境与轻量单测
 * 3. PreToolUse 覆盖：缺蓝图拦截 -> 未通过校验/待确认拦截 -> Wave 0 未冻结拦截 -> 同波 writeScopes 碰撞前移拦截
 * 4. Stop 覆盖：已绑定活跃工程蓝图时，对照当前 Phase 的 5 段闭环精准提醒未完段（按 Phase+缺口去重 1 次）
 * 5. 逃生口：#skip-plan（单次跳过蓝图门禁）
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSwarmSystemRoleName } from '../../core/antigravity-db.mjs';
import {
  BLUEPRINT_REL_PATH,
  findBlueprintSliceConflictsForAdd,
  getActiveBlueprintPhase,
  getBlueprintBinding,
  getIncompleteBlueprintGates,
  readBlueprint,
  resolveBlueprintPath,
  resolveWorkspaceHintFromPayload,
  validateBlueprint
} from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './helpers.mjs';

const WAVE0_WORKER_NAME_RE = /^(?:wave[-_]?0|freeze|contract|bootstrap|shared|base(?:line)?)(?:$|[-_\d])/i;

function collectSwarmAddWorkerNames(args) {
  const baseName = String(args?.name || '').trim();
  const names = [];
  if (baseName) names.push(baseName);
  if (Array.isArray(args?.tasks) && args.tasks.length > 0) {
    for (let i = 0; i < args.tasks.length; i += 1) {
      if (baseName) names.push(`${baseName}-${i + 1}`);
      const t = String(args.tasks[i] || '').trim();
      if (t) names.push(t);
    }
  } else if (Number.isInteger(Number(args?.n)) && Number(args.n) > 1 && baseName) {
    const count = Math.min(20, Number(args.n));
    for (let i = 0; i < count; i += 1) {
      names.push(`${baseName}-${i + 1}`);
    }
  }
  return [...new Set(names)];
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return envRoot.replace(/\\/g, '/');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/hook-dispatch.mjs 打包后位于 <plugin>/dist/
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    // 源码运行时位于 src/modules/quota-guard/
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略路径探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

export function resolveBlueprintCliPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/dist/blueprint-cli.mjs`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'blueprint-cli.mjs').replace(/\\/g, '/');
}

export function resolveSwarmPlaybookPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/swarm-playbook/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'swarm-playbook', 'SKILL.md').replace(/\\/g, '/');
}

/**
 * 构建 PreInvocation 通道 A 的 Swarm 次级手册 + 蓝图 CLI 与状态锚点（简洁高密度）
 */
export function buildSwarmPlaybookAnchor(payload, ctx) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow || {};
  const playbookPath = resolveSwarmPlaybookPath();
  const cliPath = resolveBlueprintCliPath();
  const conversationId = String(payload?.conversationId || '');
  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now
  });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;

  const lines = [
    `【天工 Swarm 施工手册与蓝图锚点】详细编排细则（5 段蓝图 / Wave 0 / inherit-share / 审改 5 要素规格 / 干净 L1 终审 / 自动接力）请按需 read_file：${playbookPath}`,
    `- 蓝图前置门禁: ${sw.requireBlueprintGate !== false ? '开启（先只读摸底+环境核查，再运行蓝图 CLI 体检落盘；无歧义且环境就绪直接自动开干，逃生口 #skip-plan）' : '关闭'}`,
    `- 确定性蓝图 CLI: node "${cliPath}" <init|validate|approve|advance|check-scope|status|close>`
  ];

  if (bp) {
    const activePhase = getActiveBlueprintPhase(bp);
    const st = activePhase?.stages;
    const stageSummary = st
      ? `freeze=${st.freeze.status}, build=${st.build.status}, review=${st.review.status}, verify=${st.verify.status}, land=${st.land.status}`
      : '无阶段';
    lines.push(
      `- 当前工作区蓝图 (${BLUEPRINT_REL_PATH}): 状态=${bp.status} | 类型=${bp.kind} | 活跃阶段=${activePhase ? `${activePhase.id}(${activePhase.title})` : '-'} [${stageSummary}] | 自动接力=${bp.relay.linked ? '已联动' : '未启用'}`
    );
  }
  return lines.join('\n');
}

/**
 * PreToolUse 蓝图门禁：校验蓝图存在、体检合法、已解除确认锁、Wave 0 已冻结、同波 writeScopes 无碰撞
 */
export function evaluateBlueprintPreToolSpawnGate(payload, args, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if (!sw || sw.requireBlueprintGate === false) return null;

  const conversationId = String(payload?.conversationId || '');
  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-plan')) return null;

  const workerName = String(args?.name || '').trim();
  const workerNames = collectSwarmAddWorkerNames(args);
  if (workerNames.length > 0 && workerNames.every((n) => isSwarmSystemRoleName(n))) return null;
  if (workerNames.length === 0 && isSwarmSystemRoleName(workerName)) return null;

  // 仅对顶层主会话生效（worker 拉 helper 或子会话不重复拦截）
  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const binding = conversationId ? getBlueprintBinding(conversationId, { dataDir, now }) : null;
  if (!wsHint && !binding) {
    // 无工作区上下文且无绑定（例如纯内存单测或非工作区对话），Fail-Open 放行
    return null;
  }

  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now
  });
  const wsDisplay = (binding?.workspaceRoot || wsHint || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const playbookPath = resolveSwarmPlaybookPath();

  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  const isForeignBlueprint = Boolean(
    bp &&
    conversationId &&
    bp.activeConversationId &&
    bp.activeConversationId !== conversationId &&
    (!binding || binding.blueprintPath !== bpPath)
  );

  // 1) 尚未创建蓝图，或既有蓝图属于其他会话残留/已终结（completed / abandoned）需要为新任务重新建图
  if (!bp || isForeignBlueprint || bp.status === 'completed' || bp.status === 'abandoned') {
    const stateDesc = isForeignBlueprint
      ? `工作区蓝图归属其他会话（${bp.activeConversationId.slice(0, 8)}），尚未为当前会话初始化蓝图`
      : (bp ? `既有蓝图已处于 ${bp.status} 态` : `工作区尚未生成 ${BLUEPRINT_REL_PATH}`);
    const reason = [
      `【天工 Swarm 蓝图前置门禁】拦截直接 swarm.add("${workerName || 'unnamed'}")：${stateDesc}。`,
      '请先完成只读摸底（可用 invoke_subagent research/flash）与本机实机环境预核查，按 5 段全链路结构（Freeze / Build / Review / Verify / Land）落盘蓝图 JSON 并运行确定性体检：',
      `  node "${cliPath}" init --workspace "${wsDisplay}"${convArg} --file "<蓝图JSON路径>"`,
      `- 体检全绿且无需求分叉/环境缺口时会自动进入 ready 态解锁派工；详细蓝图模板见：${playbookPath}`,
      '- 若本次确属纯只读调研 Swarm，请在蓝图 JSON 声明 "kind": "research"（或附带 #skip-plan 单次跳过）。'
    ].join('\n');

    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'require_swarm_blueprint',
      action: 'deny',
      conversationId,
      target: `swarm.add(${workerName || 'unnamed'})`,
      reason: `缺少有效施工蓝图（${stateDesc}），已拦截派工`
    }, { dataDir });

    return { decision: 'deny', reason };
  }

  // 2) 蓝图处于草稿态或待人工确认态（有需求歧义/架构分叉/真机环境缺口）
  if (bp.status === 'draft' || bp.status === 'needs_confirmation') {
    const validation = validateBlueprint(bp);
    const details = bp.status === 'needs_confirmation'
      ? (bp.confirmationReasons.length > 0 ? bp.confirmationReasons : validation.confirmationReasons)
      : validation.errors;
    const reason = bp.status === 'needs_confirmation'
      ? [
          `【天工 Swarm 蓝图待确认】当前蓝图（${BLUEPRINT_REL_PATH}）存在需用户拍板项，暂拦截 swarm.add("${workerName || 'unnamed'}")：`,
          ...(details.length > 0 ? details.map((d) => `- ${d}`) : ['- 蓝图处于 needs_confirmation 态']),
          `请先向用户精准确认上述分叉或降级预期；用户同意后运行以下命令解锁派工：`,
          `  node "${cliPath}" approve --workspace "${wsDisplay}"${convArg}`,
          '（或由用户在消息中附带 #skip-plan 单次放行）'
        ].join('\n')
      : [
          `【天工 Swarm 蓝图体检未通过】当前蓝图处于 draft 态，请先修复以下校验错误并重新 init：`,
          ...(details.length > 0 ? details.map((d) => `- ${d}`) : ['- 蓝图校验未通过']),
          `  node "${cliPath}" init --workspace "${wsDisplay}"${convArg} --file "<蓝图JSON路径>"`
        ].join('\n');

    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'require_swarm_blueprint',
      action: 'deny',
      conversationId,
      target: `swarm.add(${workerName || 'unnamed'}) [${bp.status}]`,
      reason: bp.status === 'needs_confirmation'
        ? `蓝图存在待确认项：${details.slice(0, 2).join('；')}`
        : `蓝图体检未通过：${details.slice(0, 2).join('；')}`
    }, { dataDir });

    return { decision: 'deny', reason };
  }

  // 3) 工程蓝图 Wave 0（freeze）前置冻结门禁
  if (bp.kind === 'engineering') {
    const activePhase = getActiveBlueprintPhase(bp);
    const freeze = activePhase?.stages?.freeze;
    const hasFreezeItems = Boolean(
      freeze && ((freeze.sharedFiles?.length || 0) > 0 || (freeze.contracts?.length || 0) > 0)
    );
    const isAllWave0 = workerNames.length > 0
      ? workerNames.every((n) => WAVE0_WORKER_NAME_RE.test(n) || isSwarmSystemRoleName(n))
      : WAVE0_WORKER_NAME_RE.test(workerName);
    if (
      hasFreezeItems &&
      freeze.status !== 'completed' &&
      freeze.status !== 'skipped' &&
      !isAllWave0
    ) {
      const sharedHint = (freeze.sharedFiles || []).slice(0, 5).join('、') || (freeze.contracts || []).slice(0, 3).join('、');
      const reason = [
        `【天工 Wave 0 冻结门禁】阶段 ${activePhase.id} 声明了待冻结的共享契约/文件（${sharedHint}），当前 freeze 状态仍为 pending，拦截直接并行派工 "${workerName || 'unnamed'}"。`,
        '请先由主协调者（或命名为 wave0-*/freeze-* 的前置攻坚切片）完成共享契约落盘并推进状态：',
        `  node "${cliPath}" advance --workspace "${wsDisplay}"${convArg} --phase "${activePhase.id}" --stage freeze --status completed`,
        '（如确需跳过请在消息中加入 #skip-plan）'
      ].join('\n');

      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'block_blueprint_wave0_unfrozen',
        action: 'deny',
        conversationId,
        target: `${activePhase.id} -> swarm.add(${workerName || 'unnamed'})`,
        reason: `Wave 0（freeze）尚未完成即尝试并行派工（${sharedHint}）`
      }, { dataDir });

      return { decision: 'deny', reason };
    }

    // 4) 同波 writeScopes 碰撞前移拦截（覆盖单派与 tasks/n 批量派工）
    const briefText = String(args?.brief || '');
    const conflictCandidates = workerNames.length > 0 ? workerNames : [workerName];
    const conflicts = [];
    const seenConflictKeys = new Set();
    for (const candidateName of conflictCandidates) {
      for (const c of findBlueprintSliceConflictsForAdd(bp, candidateName, briefText)) {
        const key = `${c.waveId}::${c.sliceId}::${c.peerSliceId}`;
        if (!seenConflictKeys.has(key)) {
          seenConflictKeys.add(key);
          conflicts.push(c);
        }
      }
    }
    if (conflicts.length > 0) {
      const desc = conflicts
        .slice(0, 3)
        .map((c) => `${c.waveId} 中 ${c.sliceId} 与 ${c.peerSliceId}(${c.peerOwner}) 重叠：${c.overlaps.map((o) => `${o.scopeA} ∩ ${o.scopeB}`).join(', ')}`)
        .join('；');
      const reason = [
        `【天工写范围碰撞拦截】检测到即将派发的 worker "${workerName}" 与蓝图同波其他切片存在 writeScopes 冲突：`,
        `- ${desc}`,
        '请先调整蓝图切片文件所有权或拆到先后波次并通过 blueprint-cli init 重新体检后再派工（逃生口 #skip-plan）。'
      ].join('\n');

      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'block_blueprint_scope_conflict',
        action: 'deny',
        conversationId,
        target: `swarm.add(${workerName})`,
        reason: `同波 writeScopes 冲突：${desc}`
      }, { dataDir });

      return { decision: 'deny', reason };
    }
  }

  return null;
}

/**
 * Stop 蓝图闭环门禁：当顶层主会话绑定了活跃工程蓝图且当前 Phase 尚有未闭环门禁时，精准提醒 1 次
 */
export function evaluateBlueprintStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const sw = settings?.modules?.quotaGuard?.swarmWorkflow;
  if (!sw || sw.requireBlueprintGate === false) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-plan')) return null;

  const wsHint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  if (!wsHint && !binding) return null;

  const bpPath = resolveBlueprintPath(conversationId, {
    workspaceRoot: wsHint,
    workspacePaths: payload?.workspacePaths,
    cwd: payload?.cwd,
    dataDir,
    now
  });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  if (!bp || bp.kind !== 'engineering') return null;
  if (bp.status !== 'ready' && bp.status !== 'executing') return null;
  // 严格归属隔离：有 activeConversationId 时须匹配；无 activeConversationId 时仅允许已显式绑定该蓝图的会话触发，避免空 ID 通配误拦同仓普通单会话
  if (bp.activeConversationId) {
    if (bp.activeConversationId !== conversationId) return null;
  } else if (!binding || binding.blueprintPath !== bpPath) {
    return null;
  }

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  const skipReview = hasEscapeHatch(lastUserInput, '#skip-review');
  const skipVerify = hasEscapeHatch(lastUserInput, '#skip-verify');
  const missing = getIncompleteBlueprintGates(bp).filter((item) => {
    if (item.stage === 'review' && skipReview) return false;
    if (item.stage === 'verify' && skipVerify) return false;
    return true;
  });

  // 仅当已实质开始执行（build/freeze 至少有一项已完成或进行中，或 bp.status === 'executing'）才触发收口兜底，避免规划刚建完等确认时误拦
  const activePhase = getActiveBlueprintPhase(bp);
  const hasStartedWork = bp.status === 'executing' ||
    activePhase?.stages?.freeze?.status === 'completed' ||
    activePhase?.stages?.build?.status === 'completed' ||
    activePhase?.stages?.build?.status === 'in_progress';
  if (!hasStartedWork || missing.length === 0) return null;

  const stageNames = missing.map((m) => m.stage);
  const phaseId = activePhase?.id || 'phase';
  const dedupeKey = `${conversationId}::blueprintStopGate::${phaseId}::${stageNames.join(',')}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, { phaseId, missing: stageNames }, { dataDir, now });

  const wsDisplay = (bp.workspaceRoot || wsHint || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const stageLabels = {
    freeze: 'Wave 0 冻结（freeze）',
    build: '并行实施（build）',
    review: '物理隔离审改清零（review）',
    verify: '实机流程与视觉验证（verify）',
    land: '阶段收口与基线提交（land）'
  };
  const missingDesc = stageNames.map((s) => stageLabels[s] || s).join('、');

  const reason = [
    `【天工蓝图闭环门禁】检测到当前活跃阶段 ${phaseId}（${activePhase?.title || ''}）尚有未闭环门禁：${missingDesc}。`,
    `请完成剩余环节并运行以下命令更新蓝图状态后再收尾：`,
    `  node "${cliPath}" advance --workspace "${wsDisplay}"${convArg} --phase "${phaseId}" --stage "<stage>" --status completed`,
    '若确实已全部闭环仅忘记登记状态，请补跑上述 advance 或 close 命令；若因外部阻塞无法完成，请在最终回复显式标注 BLOCKED / PARTIAL 及未闭环清单（逃生口 #skip-plan）。'
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'stop_blueprint_incomplete',
    action: 'continue',
    conversationId,
    target: `${phaseId} 缺 ${stageNames.join('/')}`,
    reason: `活跃工程蓝图仍有未闭环段：${missingDesc}`
  }, { dataDir });

  return { decision: 'continue', reason };
}
