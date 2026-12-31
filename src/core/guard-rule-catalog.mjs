/**
 * 天工（TianGong）守护规则单一事实目录（契约 guard-rule-catalog-v1）
 *
 * 设计铁律：
 * - 100% 纯 JavaScript，零 `node:*` 导入（供 esbuild 以 browser 平台直接打包进 src/ui/app.ts）
 * - 零第三方依赖、零 emoji、严禁 DOM 危险写入原语
 * - 统一登记所有 Hook（PreToolUse / Stop / PreInvocation）与 Sidecar 规则的中文标签、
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
      '严禁擅自将主会话、任何子代理/worker 或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_3p_swarm_add',
    label: '禁建 3P Worker',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主会话、任何子代理/worker 或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_3p_dispatch',
    label: '禁派 3P 成员',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主会话、任何子代理/worker 或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
    ]
  },
  {
    id: 'block_3p_workflow',
    label: '禁切 3P 工作流',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '严禁擅自将主会话、任何子代理/worker 或 `run_workflow` 工作流切往 Claude / GPT 等第三方池（`#allow-3p` 除外）'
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
    toldIn: ['rules/AGENTS.md', 'src/modules/quota-guard/helpers.mjs'],
    toldAnchors: [
      '`monitor` / `narrator` 结项发 `[done]` 休眠（锁定轻量模型）',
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
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: [
      '`/swarm` 下显式声明 worker 模型'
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
    toldAnchors: ['自动路由 L2 承接']
  },
  {
    id: 'route_desktop_subagent_model',
    label: '桌面 GUI 子代理轻量视觉路由',
    surface: 'PreToolUse',
    blocking: false,
    toldIn: ['assets/desktop-agent/desktop.md'],
    toldAnchors: ['默认由天工路由至轻量视觉模型']
  },
  {
    id: 'desktop_driver_missing',
    label: '桌面驱动未安装引导拦截',
    surface: 'PreToolUse',
    blocking: true,
    runtimeOnly: {
      reason: '本机未检测到 cua-driver 时前置拦截 desktop 子代理派发并输出官方安装指引，避免空跑报错'
    }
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
  // 3. 审查、任务看板、仓库卫生与实机流程验证门禁（PreToolUse / Stop / PreInvocation）
  // =========================================================================
  {
    id: 'daily_review_before_commit',
    label: '提交前独立代码审查门禁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '提交或收尾前按 `skills/review/SKILL.md` 派 1–3 名正交对抗只读子代理'
    ]
  },
  {
    id: 'repo_hygiene_before_commit',
    label: '提交前仓库卫生防泄露门禁',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'rules/portable-core.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '`git commit` 前默认校验凭据、隐私路径、Bidi 字符与编码规范（单次跳过 `#skip-hygiene`）',
      '事中安全围栏与仓库卫生（单次跳过 `#allow-danger` / `#skip-hygiene`）',
      '覆盖凭据与隐私路径泄露、Bidi 隐藏字符、JSON BOM、`.ps1` 中文缺 BOM、规则体积、过期模型 ID 与文档死链'
    ]
  },
  {
    id: 'stop_require_daily_review',
    label: '日常中大型改动审查兜底',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md', 'skills/review/SKILL.md'],
    toldAnchors: [
      '提交或收尾前按 `skills/review/SKILL.md` 派 1–3 名正交对抗只读子代理'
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
  {
    id: 'task_board_compaction_inject',
    label: '压缩后任务看板锚点重注',
    surface: 'PreInvocation',
    blocking: false,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['天工会在每次原生压缩后自动重注 `.tiangong/task-board.md` 锚点防止丢进度']
  },
  {
    id: 'stop_task_board_unchecked',
    label: '任务看板未勾选温和提醒',
    surface: 'Stop',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['收尾时若看板仍有未勾选 `- [ ]` 项将温和提醒一次（单次跳过 `#skip-plan`）']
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

  // =========================================================================
  // 4. 分层测试与回执复用护栏（PreInvocation / PreToolUse）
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
      '日常改码/返修只跑 T0（<=30 秒），阶段关门按受影响域跑 1 次 T1，大数据/压测/迁移等 T2 专项分开',
      '【天工分层测试速查】'
    ]
  },

  // =========================================================================
  // 5. 事中安全围栏、静默期与 Sidecar 基础事件
  // =========================================================================
  {
    id: 'safety_fence_fs',
    label: '事中安全围栏 · 越界删除',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['rules/AGENTS.md'],
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认'],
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
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认'],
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
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认'],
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
    toldAnchors: ['强删文件树、明文读凭据、破坏性 SQL 默认拦截，危险 Git 先确认'],
    runtimeOnly: {
      reason: '被动事中安全围栏，命中强推/硬回退/清工作区等危险 Git 命令时要求人工确认或阻断'
    }
  },
  {
    id: 'desktop_fence_browser',
    label: '桌面安全围栏 · 禁跨界调浏览器',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['assets/desktop-agent/desktop.md'],
    toldAnchors: ['严禁处理网页/Web 页面任务']
  },
  {
    id: 'desktop_fence_terminal',
    label: '桌面安全围栏 · 禁终端窗口防逃逸',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['assets/desktop-agent/desktop.md'],
    toldAnchors: ['严禁试图通过操控终端窗口']
  },
  {
    id: 'desktop_fence_sensitive_app',
    label: '桌面安全围栏 · 敏感安全/支付窗口',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['assets/desktop-agent/desktop.md'],
    toldAnchors: ['严禁操控密码管理器、系统安全中心、注册表/磁盘/组策略管理工具']
  },
  {
    id: 'desktop_fence_hotkey',
    label: '桌面安全围栏 · 高危快捷键',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['assets/desktop-agent/desktop.md'],
    toldAnchors: ['`Win+R` 运行对话框'],
    runtimeOnly: {
      reason: '被动桌面安全围栏，拦截 Win+R、Ctrl+Alt+Delete、Shift+Delete、Win+L、Alt+F4 等高危快捷键'
    }
  },
  {
    id: 'desktop_fence_foreground',
    label: '桌面安全围栏 · 前台可见接管确认',
    surface: 'PreToolUse',
    blocking: true,
    toldIn: ['assets/desktop-agent/desktop.md'],
    toldAnchors: ['禁止私自升级前台抢焦'],
    runtimeOnly: {
      reason: '被动桌面安全围栏，DirectX/游戏/自绘等窗口请求前台抢焦或全屏输入时需用户显式授权'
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
