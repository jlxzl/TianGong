/**
 * AG 常驻规则的 DSH 处置表（E09）。
 *
 * `rules/AGENTS.md` 是随 AG 版分发的九节常驻规则。DSH 版逐节给出处置：
 * - resident：进入 DSH 常驻 section（每轮都在）；
 * - onDemand：改写后按场景注入（蓝图、审查、实机、接力等）；
 * - excluded：整节排除，必须写明依赖依据。
 *
 * 这张表是验收依据，不是装饰：`test/dsh-roles-rules.test.mjs` 会断言九节全覆盖、
 * 只有 AG 配额池与 Google Flow 两节被整节排除，且保留项都指向真实存在的内容。
 */

export const AG_RULE_SECTION_MAP = Object.freeze([
  {
    index: 1,
    title: 'Swarm 五段全链路蓝图与编排总纲',
    disposition: 'onDemand',
    dshSection: 'blueprint',
    note: 'DSH 用子代理、subagent_fork、workflow 与 Agent Teams 任务板承载；蓝图阶段与写域互斥保留。'
  },
  {
    index: 2,
    title: 'L1 / L2 判别准绳与反假完工红线',
    disposition: 'resident',
    dshSection: 'alwaysOn：分工与反假完工',
    note: '反假完工红线必须每轮可见，压缩后也要重入。'
  },
  {
    index: 3,
    title: 'Worker 生命周期与跨阶段接力',
    disposition: 'onDemand',
    dshSection: 'relay-pause',
    note: 'DSH 无 Swarm worker 协议；改为子代理/Team 成员的创建、等待、回收与交接板。'
  },
  {
    index: 4,
    title: '禁切 3P 池与低配额安全收尾顺序',
    disposition: 'excluded',
    reason: 'AG 第三方模型池与 Gemini 固定配额专属；DSH 只按可靠余额或用户预算处理，无来源时不拦截。',
    note: 'DSH 保留「余额不可知时暂停自动消耗」的通用收尾原则，写在 evolution 面板与注意事项里。'
  },
  {
    index: 5,
    title: '本地开发服务器协同约定',
    disposition: 'resident',
    dshSection: 'alwaysOn：开发服务器协同',
    note: 'dev_server_* 工具与托管语义两端一致。'
  },
  {
    index: 6,
    title: '图片生成与编辑路由约定',
    disposition: 'excluded',
    reason: '整项依赖 Google Flow 登录、配额与 AG 浏览器归档，DSH 版不分发也不替代生图。',
    note: '会话中已有图片的普通预览不受影响。'
  },
  {
    index: 7,
    title: '实机流程验证与降级风险披露约定',
    disposition: 'resident',
    dshSection: 'alwaysOn：收尾门禁',
    note: '真实入口验证与降级说明保留；DSH 侧由 turn-stopping 门禁提示。'
  },
  {
    index: 8,
    title: '主动演进、事中围栏与临时静默',
    disposition: 'onDemand',
    dshSection: 'review-protocol',
    note: '演进面板与守卫总线承接；静默与逃生口保留。'
  },
  {
    index: 9,
    title: '即时记忆协议',
    disposition: 'resident',
    dshSection: 'alwaysOn：记忆即时协议',
    note: 'memory_* 工具与兜底补记在 DSH 已实现。'
  }
]);

/** 按处置分组，便于文档与控制台展示。 */
export function groupRuleSections() {
  return {
    resident: AG_RULE_SECTION_MAP.filter((section) => section.disposition === 'resident'),
    onDemand: AG_RULE_SECTION_MAP.filter((section) => section.disposition === 'onDemand'),
    excluded: AG_RULE_SECTION_MAP.filter((section) => section.disposition === 'excluded')
  };
}
