/**
 * 天工（TianGong）守护规则单一事实目录（契约 guard-rule-catalog-v1）
 *
 * 设计铁律：
 * - 100% 纯 JavaScript，零 `node:*` 导入（供 esbuild 以 browser 平台直接打包进 src/ui/app.ts）
 * - 零第三方依赖、零 emoji、严禁 DOM 危险写入原语
 * - 统一登记所有 Hook（PreToolUse / Stop / PreInvocation）、Sidecar 与蓝图 CLI 规则的中文标签、
 *   阻断属性及事前模型可见载体核对锚点（绝不将事后打回文案本身充当 toldIn）
 */

const VALID_SURFACES = Object.freeze(['PreToolUse', 'Stop', 'PreInvocation', 'Sidecar', 'CLI']);

function freezeRule(entry) {
  const out = {
    id: String(entry.id),
    label: String(entry.label),
    surface: VALID_SURFACES.includes(entry.surface) ? entry.surface : 'PreToolUse',
    blocking: Boolean(entry.blocking)
  };
  if (Array.isArray(entry.toldIn) && entry.toldIn.length > 0) {
    out.toldIn = Object.freeze([...entry.toldIn]);
  }
  if (Array.isArray(entry.toldAnchors) && entry.toldAnchors.length > 0) {
    out.toldAnchors = Object.freeze([...entry.toldAnchors]);
  }
  if (entry.runtimeOnly && typeof entry.runtimeOnly === 'object' && entry.runtimeOnly.reason) {
    out.runtimeOnly = Object.freeze({ reason: String(entry.runtimeOnly.reason) });
  }
  if (entry.legacyAlias === true) {
    out.legacyAlias = true;
  }
  if (typeof entry.missingToldGap === 'string' && entry.missingToldGap.trim()) {
    out.missingToldGap = entry.missingToldGap.trim();
  }
  return Object.freeze(out);
}

const RAW_GUARD_RULES = [
  // =========================================================================
  // 1. 禁切 3P 池与模型路由 / 缓存切模型保护（PreToolUse）
  // =========================================================================
  {
    id: 'block_3p_model_switch',
    label: '禁切 3P 池',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主规划者、任何工程师或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_3p_swarm_add',
    label: '禁建 3P Worker',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主规划者、任何工程师或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_3p_dispatch',
    label: '禁派 3P 成员',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主规划者、任何工程师或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_3p_workflow',
    label: '禁切 3P 工作流',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主规划者、任何工程师或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_duplicate_same_model_switch',
    label: '防同模型二次清缓存',
    surface: 'PreToolUse',
    blocking: true,
    runtimeOnly: {
      reason: '客户端重启后 swarm status 花名册可能滞留旧模型名，属运行态同模型二次切模型清缓存保护'
    }
  },
  {
    id: 'block_large_ctx_model_switch',
    label: '禁大上下文原地切模型',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['禁高上下文原地切模型（毁缓存），分工走子代理或新会话。']
  },
  {
    id: 'enforce_monitor_model',
    label: '锁定 monitor 模型',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['skills/swarm-playbook/SKILL.md', 'src/modules/quota-guard/helpers.mjs'],
    toldAnchors: [
      '仅在多路并行实施波次按需单派（`[readonly]` + 锁定轻量模型）',
      'monitor: ${r.monitor}'
    ]
  },
  {
    id: 'autofill_swarm_model',
    label: '按角色名补填模型',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['按任务复杂度、契约确定性与客观验收入口匹配实时配置表中的 L1 / L2 模型档位']
  },
  {
    id: 'require_explicit_swarm_model',
    label: '强制显式声明模型',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '按任务复杂度、契约确定性与客观验收入口匹配实时配置表中的 L1 / L2 模型档位',
      '按批准结果和实时角色配表显式传模型；用户指定 L1/L2 则保留，绝不把 `auto` 当作模型名'
    ]
  },
  {
    id: 'enforce_research_subagent_model',
    label: '只读子代理自动降档',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['先派 `research`/`flash` 只读子代理（天工接管固定模型）消化大上下文']
  },
  {
    id: 'override_subagent_flash',
    label: '接管子代理 flash 模型',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['先派 `research`/`flash` 只读子代理（天工接管固定模型）消化大上下文']
  },
  {
    id: 'route_delegate_subagent_model',
    label: '胶水子代理 L2 模型路由',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['串行单在途委派（免建图、自动路由 L2、在途期间主会话暂禁写）']
  },
  {
    id: 'enforce_workflow_model',
    label: '强制工作流显式模型',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['批量扇出 `run_workflow` 须经 `Args.model` 或具名模型接受天工路由']
  },
  {
    id: 'override_workflow_model',
    label: '接管工作流模型',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['批量扇出 `run_workflow` 须经 `Args.model` 或具名模型接受天工路由']
  },
  {
    id: 'gateway_model_unbound',
    label: '网关角色模型未绑定拦截',
    surface: 'PreToolUse',
    blocking: true,
    runtimeOnly: {
      reason: '宿主网关模型档位或思考强度尚未完成绑定，属运行态环境配置保护'
    }
  },

  // =========================================================================
  // 2. 低配额保护与冷启动 / 子会话压缩预警（PreToolUse / PreInvocation）
  // =========================================================================
  {
    id: 'quota_swarm_block_add',
    label: 'Swarm 低配额禁新派工',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['停新派工（禁 `swarm add` / `invoke_subagent` / `run_workflow`）'],
    runtimeOnly: {
      reason: '依据实时配额采样窗口剩余百分比触发的低配额禁新派保护'
    }
  },
  {
    id: 'quota_subagent_block_invoke',
    label: '子代理低配额禁新派',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['停新派工（禁 `swarm add` / `invoke_subagent` / `run_workflow`）'],
    runtimeOnly: {
      reason: '依据实时配额采样窗口剩余百分比触发的子代理低配额禁新派保护'
    }
  },
  {
    id: 'quota_workflow_block_run',
    label: '工作流低配额禁启动',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['停新派工（禁 `swarm add` / `invoke_subagent` / `run_workflow`）'],
    runtimeOnly: {
      reason: '依据实时配额采样窗口剩余百分比触发的工作流低配额禁启动保护'
    }
  },
  {
    id: 'cold_start_breaker',
    label: '首轮冷启动熔断',
    surface: 'PreInvocation',
    blocking: true,
    legacyAlias: true,
    runtimeOnly: {
      reason: '历史冷启动熔断事件兼容别名，运行态依据大上下文体积与缓存闲置/切模型实时触发'
    }
  },
  {
    id: 'cold_start_model_switch',
    label: '首轮切模型冷启动熔断',
    surface: 'PreInvocation',
    blocking: true,
    runtimeOnly: {
      reason: '运行态监测大上下文首次切入未预热模型，防止 20 倍未命中输入计费'
    }
  },
  {
    id: 'cold_start_idle_terminate',
    label: '首轮闲置冷启动熔断',
    surface: 'PreInvocation',
    blocking: true,
    runtimeOnly: {
      reason: '运行态监测大上下文闲置超过缓存窗口后触发熔断，防止 20 倍未命中输入计费'
    }
  },
  {
    id: 'cold_start_idle_warn',
    label: '首轮闲置冷启动提醒',
    surface: 'PreInvocation',
    blocking: false,
    runtimeOnly: {
      reason: '运行态监测大上下文缓存可能过期时注入非阻断提示'
    }
  },
  {
    id: 'cold_start_disabled',
    label: '首轮冷启动保护已关闭',
    surface: 'PreInvocation',
    blocking: false,
    runtimeOnly: {
      reason: '运行态冷启动动作配置为关闭时的放行审计记录'
    }
  },
  {
    id: 'child_context_compaction_guard',
    label: '子会话防爆压缩预警',
    surface: 'PreInvocation',
    blocking: false,
    runtimeOnly: {
      reason: '运行态监测子会话上下文逼近 510K 自动压缩线时按档位注入收口提醒'
    }
  },
  {
    id: 'quota_hard_wind_down',
    label: '主会话低配额强收尾',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['强收尾或 `/handoff`'],
    runtimeOnly: {
      reason: '运行态配额采样触达强收尾线时注入主会话收尾指令'
    }
  },
  {
    id: 'quota_swarm_soft_freeze',
    label: '多代理低配额只收不发',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['软冻结（只收不发）'],
    runtimeOnly: {
      reason: '运行态配额采样触达多代理软冻结线时注入只收不发提示'
    }
  },
  {
    id: 'quota_child_brake',
    label: '子会话低配额紧急刹车',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['主会话唯一汇总、子会话轻量刹车'],
    runtimeOnly: {
      reason: '运行态低配额强收尾期向子会话注入轻量刹车提示'
    }
  },
  {
    id: 'quota_child_soft_brake',
    label: '子会话低配额预警刹车',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['主会话唯一汇总、子会话轻量刹车'],
    runtimeOnly: {
      reason: '运行态低配额软冻结期向子会话注入预警刹车提示'
    }
  },

  // =========================================================================
  // 3. 审查、仓库卫生与实机流程验证门禁（PreToolUse / Stop）
  // =========================================================================
  {
    id: 'stop_require_review_loop',
    label: 'Swarm 未审查防偷懒门禁',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '写码或获 `grant-repair` 者**禁自签放行**，新独立成员清零 `0 Critical / 0 Major / 0 Minor`',
      '原则上修复至 `0 Critical / 0 Major / 0 Minor`'
    ]
  },
  {
    id: 'daily_review_before_commit',
    label: '提交前独立代码审查门禁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '单轮实质业务源码达阈值（默认 ≥3 文件或 ≥60 行）时，提交或收尾前按 `skills/review/SKILL.md` 派 1–3 名正交对抗只读子代理（`invoke_subagent`，`research`/`flash`）盲审 diff 与 `docs/review-checklist.md` 或 `.tiangong/review-checklist.md`，逐项核实修复（`#skip-review`）'
    ]
  },
  {
    id: 'repo_hygiene_before_commit',
    label: '提交前仓库卫生防泄露门禁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/portable-core.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '事中安全围栏与仓库卫生（单次跳过 `#allow-danger` / `#skip-hygiene`）',
      '覆盖凭据与隐私路径泄露、Bidi 隐藏字符、JSON BOM、`.ps1` 中文缺 BOM、规则体积、过期模型 ID 与文档死链'
    ],
    missingToldGap: 'Antigravity 主常驻规则 rules/AGENTS.md 未事前说明 git commit 前置仓库卫生硬拦截门禁及 #skip-hygiene 逃生口（当前仅写在 rules/portable-core.md，skills/review/SKILL.md 仅列为可选扫描）'
  },
  {
    id: 'stop_require_daily_review',
    label: '日常中大型改动审查兜底',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '单轮实质业务源码达阈值（默认 ≥3 文件或 ≥60 行）时，提交或收尾前按 `skills/review/SKILL.md` 派 1–3 名正交对抗只读子代理（`invoke_subagent`，`research`/`flash`）盲审 diff 与 `docs/review-checklist.md` 或 `.tiangong/review-checklist.md`，逐项核实修复（`#skip-review`）'
    ]
  },
  {
    id: 'stop_require_live_verification',
    label: '实机验证防偷懒门禁',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '本节与 `Stop` 兜底门禁**默认开启**（默认态静默生效；收到「实机流程验证: 关闭」覆写或消息含 `#skip-verify` 时跳过）',
      '构测或只读巡检 ≠ 实机生效'
    ]
  },

  // =========================================================================
  // 4. 工程蓝图、主规划写锁、胶水委派与看门狗休眠（PreToolUse / Stop / PreInvocation）
  // =========================================================================
  {
    id: 'require_swarm_blueprint',
    label: '工程蓝图前置与全图依赖门禁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '工程蜂群或可写子代理首次派工前（含无斜杠任务，`#skip-plan` 除外）主动读 `skills/swarm-playbook/SKILL.md`',
      '用 `dist/blueprint-cli.mjs` 体检并绑定 `.tiangong/swarm-blueprint.json`'
    ]
  },
  {
    id: 'coordinator_write_lock',
    label: '主规划者代码写锁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '进入多人可写工程编排后，主规划者专司架构、依赖、调度、裁决、核验与交付，**严禁直改业务代码、测试、迁移脚本或补丁**'
    ]
  },
  {
    id: 'workflow_blueprint_write_lock',
    label: '工作流蓝图主规划写锁拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '含禁止借 `run_workflow` 绕过，仅剩 1 处缺陷、暂停或自动换脑后仍锁定，直至工程收口或放弃',
      '亦严禁调用 `run_workflow` 绕过切片原子预占与写锁'
    ]
  },
  {
    id: 'block_blueprint_wave0_unfrozen',
    label: '契约基线未冻结拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '共享契约与多模块直引文件由 `freeze` 切片冻结并出版本摘要',
      '只要前置依赖、共享契约、范围互斥与资源满足，允许跨阶段、跨波次并行派发，不等无关慢线；同时严禁绕过真实依赖抢跑'
    ]
  },
  {
    id: 'block_blueprint_scope_conflict',
    label: '写范围与资源冲突拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '就绪切片按依赖与资源锁原子预占',
      '同阶段内每个文件由唯一切片独占'
    ]
  },
  {
    id: 'stop_blueprint_incomplete',
    label: '蓝图多阶段闭环兜底',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '退场换脑不等于交付',
      '多人工程须按批准定义取证，禁靠改模式、手填状态或跳提醒解写锁'
    ]
  },
  {
    id: 'swarm_plan_drift_remind',
    label: 'Swarm 蜂巢计划漂移提醒',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['`.system_generated/swarm/plan.json` 仅在增改派或目标变化时增量更新']
  },
  {
    id: 'on_demand_inject',
    label: '按需配置与角色表注入',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['模型分层与开关状态以按需注入的「天工实时配置表」为准']
  },
  {
    id: 'single_session_delegate_allow',
    label: '单会话胶水委派放行',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['串行单在途委派（免建图、自动路由 L2、在途期间主会话暂禁写）']
  },
  {
    id: 'single_session_delegate_guard',
    label: '单会话胶水委派串行拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '串行单在途委派（免建图、自动路由 L2、在途期间主会话暂禁写）'
    ]
  },
  {
    id: 'delegate_inflight_write_guard',
    label: '胶水子代理在途主会话写锁拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['在途期间主会话暂禁写']
  },
  {
    id: 'workflow_delegate_inflight_guard',
    label: '胶水子代理在途工作流冲突拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['在途期间主会话暂禁写'],
    missingToldGap: 'rules/AGENTS.md 仅写明单会话 [delegate] 委派「在途期间主会话暂禁写」，未明确告知在途期间同样禁止并发调用 run_workflow'
  },
  {
    id: 'monitor_paused_notice',
    label: '看门狗暂停静默提示',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['临时暂停用 `/pause` + `/resume`（挂起换脑、保写锁、阻看门狗空转）']
  },
  {
    id: 'monitor_inactive_notice',
    label: '看门狗非活跃休眠提示',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['`monitor` / `narrator` 结项发 `[done]` 休眠，非要求不强杀']
  },
  {
    id: 'monitor_paused_schedule_suppress',
    label: '暂停态看门狗定时轮询拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: [
      'rules/AGENTS.md',
      'skills/swarm-playbook/SKILL.md',
      'src/modules/quota-guard/pre-invocation.mjs',
      'src/modules/quota-guard/pre-tool-use.mjs'
    ],
    toldAnchors: [
      '临时暂停用 `/pause` + `/resume`（挂起换脑、保写锁、阻看门狗空转）',
      '暂停期间钩子自动阻断 `monitor` 发 `[stall]` 与调用 `schedule` 续定定时器',
      '【天工暂停静默提示】',
      '【天工看门狗暂停守卫】'
    ]
  },
  {
    id: 'monitor_inactive_schedule_suppress',
    label: '收口态看门狗定时轮询拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: [
      'rules/AGENTS.md',
      'skills/swarm-playbook/SKILL.md',
      'src/modules/quota-guard/pre-invocation.mjs',
      'src/modules/quota-guard/pre-tool-use.mjs'
    ],
    toldAnchors: [
      '`monitor` / `narrator` 结项发 `[done]` 休眠，非要求不强杀',
      '【天工暂停静默提示】',
      '【天工看门狗暂停守卫】'
    ]
  },
  {
    id: 'monitor_paused_suppress',
    label: '暂停态看门狗唤醒拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: [
      'rules/AGENTS.md',
      'skills/swarm-playbook/SKILL.md',
      'src/modules/quota-guard/pre-invocation.mjs',
      'src/modules/quota-guard/pre-tool-use.mjs'
    ],
    toldAnchors: [
      '临时暂停用 `/pause` + `/resume`（挂起换脑、保写锁、阻看门狗空转）',
      '暂停期间钩子自动阻断 `monitor` 发 `[stall]` 与调用 `schedule` 续定定时器',
      '【天工暂停静默提示】',
      '【天工看门狗暂停守卫】'
    ]
  },
  {
    id: 'monitor_inactive_suppress',
    label: '收口态看门狗唤醒拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: [
      'rules/AGENTS.md',
      'skills/swarm-playbook/SKILL.md',
      'src/modules/quota-guard/pre-invocation.mjs',
      'src/modules/quota-guard/pre-tool-use.mjs'
    ],
    toldAnchors: [
      '`monitor` / `narrator` 结项发 `[done]` 休眠，非要求不强杀',
      '【天工暂停静默提示】',
      '【天工看门狗暂停守卫】'
    ]
  },

  // =========================================================================
  // 5. 自动换脑与上下文健康（PreInvocation / PreToolUse / Stop / Sidecar）
  // =========================================================================
  {
    id: 'cycle_should_yield',
    label: '自动换脑退场提醒',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['经 `blueprint-cli.mjs yield` 释租退场'],
    runtimeOnly: {
      reason: '依据运行态上下文水位、压缩次数或业务成员数触发自动换脑退场提示'
    }
  },
  {
    id: 'cycle_block_next_phase_in_old_session',
    label: '老会话越线开下阶段拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '经 `blueprint-cli.mjs yield` 释租退场',
      '原会话释租后禁派工或改交接成果'
    ],
    runtimeOnly: {
      reason: '依据运行态上下文水位与压缩红线，拦截旧会话在阶段切换边界继续开新实施波次'
    }
  },
  {
    id: 'cycle_stop_require_yield',
    label: '自动换脑退场防忘兜底',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['经 `blueprint-cli.mjs yield` 释租退场'],
    runtimeOnly: {
      reason: '依据运行态换脑红线检测旧会话尚有后续阶段却未执行 yield 时触发一次兜底提醒'
    }
  },
  {
    id: 'session_context_health_remind',
    label: '会话上下文健康提醒',
    surface: 'PreInvocation',
    blocking: false,
    runtimeOnly: {
      reason: '运行态监测无蓝图普通会话触达上下文建议线或被动压缩时注入轻提醒'
    }
  },
  {
    id: 'blueprint_session_cycled',
    label: 'Sidecar 自动换脑拉起新会话',
    surface: 'Sidecar',
    blocking: false,
    runtimeOnly: {
      reason: 'Sidecar 核验旧会话彻底空闲后自动拉起全新干净会话并交接租约'
    }
  },
  {
    id: 'blueprint_cycle_hard_stopped',
    label: '自动换脑无进展硬停',
    surface: 'Sidecar',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['连续 2 轮零新验收触发硬停交用户拍板'],
    runtimeOnly: {
      reason: 'Sidecar 自动换脑连续无新增客观验收成果时触发硬停保护，须用户介入'
    }
  },
  {
    id: 'blueprint_cycle_paused_low_quota',
    label: '低配额暂停自动换脑',
    surface: 'Sidecar',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['低配额/崩溃不拉起'],
    runtimeOnly: {
      reason: 'Sidecar 检测到低配额保护区时暂停自动换脑拉起新会话'
    }
  },
  {
    id: 'blueprint_cycle_orphan_spawn',
    label: '自动换脑孤儿会话待核查',
    surface: 'Sidecar',
    blocking: false,
    runtimeOnly: {
      reason: 'Sidecar 换脑过程检测到孤儿或重复拉起会话的运行态告警事件'
    }
  },
  {
    id: 'blueprint_cycle_spawn_unconfirmed',
    label: '自动换脑建会结果未确认',
    surface: 'Sidecar',
    blocking: false,
    runtimeOnly: {
      reason: 'Sidecar 调用建会接口后未回查到唯一确认会话的运行态保护事件'
    }
  },
  {
    id: 'blueprint_cycle_spawn_failed',
    label: '自动换脑拉起新会话失败',
    surface: 'Sidecar',
    blocking: false,
    runtimeOnly: {
      reason: 'Sidecar 自动换脑调用宿主建会接口失败的运行态审计事件'
    }
  },

  // =========================================================================
  // 6. 分层测试与回执复用护栏（PreInvocation / PreToolUse）
  // =========================================================================
  {
    id: 'test_receipt_sealed',
    label: '测试通过回执封存',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['skills/test-craft/SKILL.md'],
    toldAnchors: ['仅零失败、零跳过、测试期间工作树零改动的隔离本地测试可封存为工作区通过回执']
  },
  {
    id: 'test_craft_guidance_inject',
    label: '分层测试与回执状态注入',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md', 'skills/test-craft/SKILL.md'],
    toldAnchors: ['遵循项目测试契约（`docs/test-tiers.json`）与 `skills/test-craft/SKILL.md`']
  },
  {
    id: 'test_receipt_reuse_state_a',
    label: '测试回执复用拦截（零改动同快照）',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['skills/test-craft/SKILL.md', 'src/modules/quota-guard/test-craft-guard.mjs'],
    toldAnchors: [
      '状态 A（零代码变动、完全同快照，含仅执行 `git commit`）',
      '当前工作树零代码改动，可直接复用无需重跑（强跑附 #force-test）'
    ]
  },
  {
    id: 'test_receipt_reuse_state_b',
    label: '测试回执复用拦截（纯发版元数据）',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['skills/test-craft/SKILL.md', 'src/modules/quota-guard/test-craft-guard.mjs'],
    toldAnchors: [
      '状态 B（仅文档/CHANGELOG 与 manifest/常量纯版本号升版）',
      '发版免重跑全量'
    ]
  },
  {
    id: 'test_receipt_reuse_state_c',
    label: '测试回执复用拦截（局部非核心增量）',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['skills/test-craft/SKILL.md', 'src/modules/quota-guard/test-craft-guard.mjs'],
    toldAnchors: [
      '状态 C（距近期全量通过仅做少量非核心隔离文件微调）',
      '建议改跑'
    ]
  },
  {
    id: 'test_craft_daily_full_guard',
    label: '日常开发误跑全量测试引导拦截',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/test-craft/SKILL.md', 'src/modules/quota-guard/test-craft-guard.mjs'],
    toldAnchors: [
      '日常改码/返修只跑 T0（<=30 秒，不明用 `test-plan --compact`），阶段关门按受影响域跑 1 次 T1，大数据/压测/迁移等 T2 专项分开',
      '【天工分层测试速查】'
    ]
  },

  // =========================================================================
  // 7. 事中安全围栏、静默期与 Sidecar 基础事件
  // =========================================================================
  {
    id: 'safety_fence_fs',
    label: '事中安全围栏 · 越界删除',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认；确需执行附 `#allow-danger`。'],
    runtimeOnly: {
      reason: '被动事中安全围栏，命中强制删除目录/越界破坏文件树模式时实时阻断'
    }
  },
  {
    id: 'safety_fence_secret',
    label: '事中安全围栏 · 凭据保护',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认；确需执行附 `#allow-danger`。'],
    runtimeOnly: {
      reason: '被动事中安全围栏，命中明文读取或外传凭据模式时实时阻断'
    }
  },
  {
    id: 'safety_fence_sql',
    label: '事中安全围栏 · SQL 防毁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认；确需执行附 `#allow-danger`。'],
    runtimeOnly: {
      reason: '被动事中安全围栏，命中无条件删库/清表等破坏性 SQL 模式时实时阻断'
    }
  },
  {
    id: 'safety_fence_git',
    label: '事中安全围栏 · Git 危险操作',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认；确需执行附 `#allow-danger`。'],
    runtimeOnly: {
      reason: '被动事中安全围栏，命中强推/硬回退/清工作区等危险 Git 命令时要求人工确认或阻断'
    }
  },
  {
    id: 'silent_mode',
    label: '全局静默期抑制',
    surface: 'PreToolUse',
    blocking: false,
    legacyAlias: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['暂停非安全类质量门禁，安全围栏与审计保持']
  },
  {
    id: 'quiet_hour',
    label: '全局静默期抑制',
    surface: 'PreToolUse',
    blocking: false,
    legacyAlias: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['暂停非安全类质量门禁，安全围栏与审计保持']
  },
  {
    id: 'cache_unexpected_drop',
    label: '同模型缓存突发掉 0',
    surface: 'Sidecar',
    blocking: false,
    runtimeOnly: {
      reason: 'Sidecar 缓存监测到同模型连续调用缓存命中率突降时的异常观测事件'
    }
  },
  {
    id: 'auto_update',
    label: '后台自动更新',
    surface: 'Sidecar',
    blocking: false,
    runtimeOnly: {
      reason: 'Sidecar 空闲静默热更新生命周期审计事件'
    }
  },

  // =========================================================================
  // 8. 蓝图 CLI 核心拒绝码（CLI）
  // =========================================================================
  {
    id: 'REPAIR_CIRCUIT_BREAKER',
    label: '返修软熔断（需设计收敛）',
    surface: 'CLI',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '遇归属阻塞或熔断（软 3 `--design-reviewed`/硬 5 总 8）交用户拍板',
      'L1 软熔断（默认审查返修第 3 轮）'
    ]
  },
  {
    id: 'REPAIR_HARD_STOP',
    label: '返修硬熔断（须用户拍板）',
    surface: 'CLI',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '遇归属阻塞或熔断（软 3 `--design-reviewed`/硬 5 总 8）交用户拍板',
      'L2 硬熔断（默认审查返修第 5 轮或含编译累计达 8 轮，不可模型自解）'
    ]
  },
  {
    id: 'BUILD_FAILURE_EVIDENCE_REQUIRED',
    label: '编译返修缺少失败回执证据',
    surface: 'CLI',
    blocking: true,
    missingToldGap: 'skills/swarm-playbook/SKILL.md 仅说明可用 --repair-kind build 区分纯编译修复，未事前告知必须存在本轮真实构建/测试失败回执且不得在独立审查 FAIL 之后改传 build 绕过审查熔断'
  },
  {
    id: 'SCOPE_CONFLICT',
    label: '切片范围或资源互斥冲突',
    surface: 'CLI',
    blocking: true,
    toldIn: ['skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['同阶段内每个文件由唯一切片独占'],
    runtimeOnly: {
      reason: 'CLI 运行态对账校验目标切片与当前在途切片的 writeScopes/inputs/resources 实时互斥冲突'
    }
  },
  {
    id: 'HANDOVER_UNPROVEN',
    label: '原写作者交回未核实',
    surface: 'CLI',
    blocking: true,
    toldIn: ['skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['先收回原写权并通过 `grant-repair` 授予限定在本切片 `writeScopes` 的修复权'],
    runtimeOnly: {
      reason: 'CLI 运行态对账核验原写作者空闲交回与局部快照基线失败时拒绝转授写权'
    }
  },
  {
    id: 'OUT_OF_SCOPE_DIRTY',
    label: '工作树存在蓝图范围外脏改动',
    surface: 'CLI',
    blocking: true,
    toldIn: ['skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['无蓝图写范围外未知脏改动'],
    runtimeOnly: {
      reason: 'CLI yield 运行态工作树脏改动对账，防止范围外未收口改动带入换脑'
    }
  },
  {
    id: 'ACTIVE_WORKERS_REMAIN',
    label: '仍有在途业务成员未退役',
    surface: 'CLI',
    blocking: true,
    toldIn: ['skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['当全图无 `in_progress` 切片、无在途可写委托/业务成员'],
    runtimeOnly: {
      reason: 'CLI yield 运行态宿主在途业务成员对账，防止旧会话仍有活跃成员时释租退场'
    }
  },
  {
    id: 'STRUCTURAL_BLOCKER',
    label: '结构性写归属硬阻塞',
    surface: 'CLI',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: [
      '遇归属阻塞或熔断（软 3 `--design-reviewed`/硬 5 总 8）交用户拍板',
      '结构性写归属硬阻塞前置拦截（退出码 `4` / `STRUCTURAL_BLOCKER`）'
    ]
  },
  {
    id: 'LOW_QUOTA_PAUSED',
    label: '低配额暂停自动换脑交接',
    surface: 'CLI',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['低配额/崩溃不拉起'],
    runtimeOnly: {
      reason: 'CLI yield 运行态检测到低配额保护区时阻止继续自动换脑'
    }
  },
  {
    id: 'CYCLE_HARD_STOPPED',
    label: '自动换脑已触发无进展硬停',
    surface: 'CLI',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['连续 2 轮零新验收触发硬停交用户拍板'],
    runtimeOnly: {
      reason: 'CLI yield 运行态检测到蓝图已处于连续无进展硬停态，需用户拍板恢复'
    }
  },
  {
    id: 'BLUEPRINT_IN_PROGRESS',
    label: '仍有在途切片或资源锁未收口',
    surface: 'CLI',
    blocking: true,
    toldIn: ['skills/swarm-playbook/SKILL.md'],
    toldAnchors: ['当全图无 `in_progress` 切片、无在途可写委托/业务成员'],
    runtimeOnly: {
      reason: 'CLI yield 运行态对账检测到仍有 in_progress 切片、未收口租约或活跃资源锁'
    }
  }
];

export const GUARD_RULE_CATALOG = Object.freeze(RAW_GUARD_RULES.map(freezeRule));

const CATALOG_BY_ID = new Map(GUARD_RULE_CATALOG.map((item) => [item.id, item]));

export const RULE_LABELS = Object.freeze(
  Object.fromEntries(GUARD_RULE_CATALOG.map((item) => [item.id, item.label]))
);

const BLOCKING_RULES = Object.freeze(GUARD_RULE_CATALOG.filter((item) => item.blocking));

/**
 * 按规则 ID 获取完整的目录元数据；未登记或参数非法时 Fail-Open 返回 null
 */
export function getGuardRuleMeta(id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  return CATALOG_BY_ID.get(id.trim()) || null;
}

/**
 * 按规则 ID 获取中文展示标签；未登记时回退原始 ID 字符串
 */
export function getGuardRuleLabel(id) {
  if (id === null || id === undefined) return '';
  const key = String(id).trim();
  if (!key) return '';
  const meta = CATALOG_BY_ID.get(key);
  return meta ? meta.label : key;
}

/**
 * 返回全部具备阻断/拦截/硬停语义（blocking === true）的规则列表（只读冻结数组）
 */
export function listBlockingGuardRules() {
  return BLOCKING_RULES;
}

/**
 * 返回按规则 ID 索引的 Map 浅拷贝，避免调用方误改内部单源索引
 */
export function getGuardRuleCatalogMap() {
  return new Map(CATALOG_BY_ID);
}
