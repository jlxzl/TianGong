/**
 * Quota Guard - PreInvocation 按需配置注入器
 *
 * 取代无条件的 SessionStart 全局广播，将动态配置按职责拆为五条按需通道：
 * 1. 通道 A（Swarm 实时配表）：根据显式指令、活跃树、绑定蓝图或当前接力阶段唤醒；
 *    按会话、角色、计划、阶段、配置及压缩代次去重，普通单会话与无关子代理零打扰。
 * 2. 通道 B（实机流程验证覆写声明）：常驻规则第 7 节默认开启且静默；仅非默认态或恢复开启时注入 1 行覆写声明
 * 3. 通道 C（日常代码审查护卫覆写声明）：默认双出口开启且静默；仅非默认态或恢复开启时注入 1 行覆写声明
 * 4. 通道 D（前端交互工艺 UI Craft）：仅顶层主会话生效；非前端/纯讨论/纯后端零注入零写盘，
 *    通过显式 /ui-craft、首轮前端意图（信号 A）或工具循环前端文件轨迹（信号 B）静默唤醒
 * 5. 通道 E（Sculta 3D 建模自触发）：仅顶层主会话生效；非 3D 会话零注入零写盘，
 *    通过显式 /sculta-3d、首轮硬表面/CAD 3D 建模意图（信号 A）或 .sculta 文件轨迹（信号 B）静默唤醒
 * 6. 通道 F（CodeGraph 索引自动感知）：仅工作区存在 .codegraph/codegraph.db 时向主会话与非系统子代理注入精确 projectPath 与工具分工边界
 * 7. 通道 G（调研隔离防膨胀轻提醒）：顶层主会话单轮直读/检索高频且未派 research 子代理时去重轻提醒 1 次
 */

import { redactCredentialsDeep } from '../../core/privacy-redact.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { READ_ONLY_OR_SANDBOX_SUBAGENTS, readQuotaSamples } from '../../core/antigravity-db.mjs';
import { detectCodegraphWorkspace, formatCodegraphInjectMessage } from '../../core/codegraph-detect.mjs';
import { countTranscriptCompactions } from '../../core/compaction-tracker.mjs';
import { appendEvent } from '../../core/events.mjs';
import { appendPendingSignal } from '../../core/friction-log.mjs';
import { formatHostSubagentModelArg, isThirdPartyModel } from '../../core/models.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { formatTaskBoardCompactionMessage, readWorkspaceTaskBoard } from '../../core/task-board.mjs';
import { auditPersonalRules, formatPersonalRulesAuditText } from '../../core/personal-rules-audit.mjs';
import { resolveDesignSystemPath } from '../../core/repo-tiangong.mjs';
import { readPersonalDocsConfigForDelivery } from '../../core/tiangong-home.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { buildDesktopDriverInstallHint, probeDesktopDriverFast } from '../../core/desktop-driver.mjs';
import { extractUserRequestPlainText, hasUserDirective } from './escape-hatch.mjs';
import {
  extractAppliedEditPathsFromGeneric,
  extractPathsFromTruncatedEdits,
  parseToolArgsObject,
  readTranscriptTailEntries,
  resolveTranscriptPath,
  unwrapArray,
  unwrapBool,
  unwrapString
} from './live-verification-guard.mjs';
import {
  formatDailyReviewOverrideText,
  formatLiveVerificationOverrideText,
  formatSculta3dOverrideText,
  formatSwarmRoleTableText,
  formatUiCraftOverrideText,
  getDailyReviewMode,
  getLiveVerificationMode,
  getSculta3dMode,
  getUiCraftMode,
  hasEscapeHatch,
  isConversationInWindDown,
  isFrontendUiPath,
  isSculta3dPath,
  resolveWorkspaceHintFromPayload
} from './helpers.mjs';

const NO_DELEGATION = /(?:单会话|单人完成|(?:禁(?:止)?|不要|不许|不得|不|别|勿|无需)\s*(?:派工|派人|分工|委派|开蜂群|(?:使用|用|开|启用|调用)?(?:子代理|子会话|蜂群|\s*\/swarm\b))|\b(?:no\s+(?:delegation|subagents?|swarm)|single[- ]session|do not delegate)\b)/i;
const PERSONAL_RULES_TIDY_ACTION_RE = /(?:整理|瘦身|拆分|拆解|精简|压缩|体检|审计|梳理|归类|挂接|接入|建索引|清理)/;
const PERSONAL_RULES_TIDY_TARGET_RE = /(?:个人规则|全局规则|环境规则|环境文档|环境笔记|本机环境|个人文档|个人笔记|全局约定|CLAUDE\.md|AGENTS\.md)/i;
const PERSONAL_RULES_CODE_DEV_EXCLUDE_RE = /(?:天工(?:源码|仓库|代码|项目|模块)|在天工里(?:开发|实现|加入|写)|(?:新建|修改|调试)\s*(?:personal-docs|personal-rules-audit|on-demand-inject|asset-audit|project-context-ops|context-ops-cli))/i;
const PERSONAL_RULES_AUDIT_HINT_COOLDOWN_MS = 7 * 24 * 3600 * 1000;
const PERSONAL_RULES_AUDIT_DISMISS_MS = 30 * 24 * 3600 * 1000;
const KB_SLASH_RE = /(?:^|[\s(（【\[])\/kb(?:-(audit|init|sync)|\s+(audit|init|sync))(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const KB_AUDIT_RE = /(?:评估|体检|盘点|清理|排查|审查|核验|复核|整理).{0,16}(?:过时|冗余|废旧)?(?:记忆|外部记忆|外部导入|项目规则|项目文档|知识资产|演进收件箱|待审提案|天工.{0,6}收件箱)|(?:记忆|规则|项目文档|演进收件箱).{0,12}(?:哪些过时|有没有过时|做一次整体评估|整体评估|定期评估)/i;
const KB_SINGLE_CORRECTION_RE = /(?:这|那|该|刚才这|刚才那)条.{0,8}记忆|#memory-stale\b/i;
const KB_INIT_RE = /(?:给|为)?(?:这个|当前|该)?(?:新|旧|老)?项目.{0,12}(?:初始化|建档|创建|建立|生成).{0,16}(?:索引|项目地图|宏观地图|说明文档|文档索引|知识导航)|(?:旧|老|新)项目.{0,8}(?:接管|建档|建索引|建地图)/i;
const KB_SYNC_RE = /(?:同步|刷新|更新).{0,14}(?:项目地图|宏观地图|项目文档索引|项目索引|文档水位|项目说明文档)|(?:项目地图|项目索引|文档索引).{0,10}(?:同步|增量更新|漂移检查|查死链)/i;

const KB_NEGATE_PREFIX_RE = /(?:不要|不用|别|无需|先不|暂不)\s*$/;

function hasPositiveMatch(plain, regex) {
  const m = regex.exec(plain);
  if (!m) return false;
  const before = plain.slice(Math.max(0, m.index - 8), m.index);
  return !KB_NEGATE_PREFIX_RE.test(before);
}

export function detectKbIntent(rawUserText = '') {
  const plain = extractUserRequestPlainText(rawUserText);
  if (!plain || plain.length < 3) return null;
  const slash = KB_SLASH_RE.exec(plain);
  if (slash) {
    const mode = String(slash[1] || slash[2] || 'audit').toLowerCase();
    return { mode: ['audit', 'init', 'sync'].includes(mode) ? mode : 'audit', explicit: true };
  }
  if (PERSONAL_RULES_CODE_DEV_EXCLUDE_RE.test(plain)) return null;
  if (KB_SINGLE_CORRECTION_RE.test(plain)) return null;
  if (hasPositiveMatch(plain, KB_SYNC_RE)) return { mode: 'sync', explicit: false };
  if (hasPositiveMatch(plain, KB_INIT_RE)) return { mode: 'init', explicit: false };
  if (hasPositiveMatch(plain, KB_AUDIT_RE)) return { mode: 'audit', explicit: false };
  return null;
}

function buildKbAwakeningProtocolText(mode, workspaceHint = '') {
  const ws = String(workspaceHint || '').trim();
  const wsArg = ws ? ` --workspace "${ws.replace(/\\/g, '/')}"` : '';
  const cliLine = mode === 'init'
    ? `node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init${wsArg} --json`
    : mode === 'sync'
      ? `node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync${wsArg} --refresh-auto --json`
      : `node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" audit${wsArg} --scope ${ws ? 'project' : 'all'} --json`;
  const extraHint = mode === 'audit'
    ? '- 聚焦当前项目用 `--scope project`；若要做跨项目全库大扫除（含按项目分布与碎片合并簇），改传 `--scope all`。演进收件箱全部待审提案（含跨工作区共见项）均须一并审阅呈报；严禁以批量 `verify` 充当瘦身清理，批复后经 `apply-memory-actions` 事务落盘（含 `approve_proposal`/`reject_proposal`，单次跳过 `#skip-kb`）。'
    : mode === 'init'
      ? '- 无候选文档死链且不动手写规则时默认直通执行（遇 `.gitignore` 忽略自动切 `--local-only`）：落盘骨架后按业务域下钻源码实证，填实「业务能力路由」语义区并锁定水位线，收尾呈报路由表供用户事后纠偏（单次跳过 `#skip-kb`）。'
      : '- 若尚未建档须先转 `/kb-init`；除目录/死链硬漂移外，命中 `needsSemanticReview`（锚点改动/高热模块/L2 单边过期）须按受影响模块 diff 定向复核，纯地图局部微调直接更新并展示 diff 后推进水位线，删改用户文档/记忆须先确认（单次跳过 `#skip-kb`）。';
  const headerLine = mode === 'audit'
    ? `请先按 \`skills/kb-${mode}/SKILL.md\` 规程执行确定性 CLI 拿到真实账单，再对照代码语义核实，绝不未经用户确认擅自删改手写规则、文档或记忆库：`
    : `请先按 \`skills/kb-${mode}/SKILL.md\` 规程执行确定性 CLI 拿到真实账单，按源码实证更新业务能力路由地图（严禁擅改手写规则、文档或记忆库）：`;
  return [
    `【天工知识资产与项目导航唤醒（/kb-${mode}）】`,
    headerLine,
    `- 首步命令：\`${cliLine}\`（将 \`<PLUGIN_ROOT>\` 替换为当前天工插件目录）`,
    extraHint
  ].join('\n');
}

export function detectPersonalRulesTidyIntent(rawUserText = '') {
  const plain = extractUserRequestPlainText(rawUserText);
  if (!plain || plain.length < 4) return false;
  if (PERSONAL_RULES_CODE_DEV_EXCLUDE_RE.test(plain)) return false;
  if (!PERSONAL_RULES_TIDY_ACTION_RE.test(plain)) return false;
  if (!PERSONAL_RULES_TIDY_TARGET_RE.test(plain)) return false;
  // 排除明确否定（如“不用整理个人规则”）
  if (/(?:不要|不用|别|无需|先不)\s*(?:整理|瘦身|拆分|精简|压缩|体检)/.test(plain)) return false;
  return true;
}

function buildPersonalRulesTidyProtocolText(report) {
  const summaryText = formatPersonalRulesAuditText(report);
  return [
    '【天工个人规则瘦身与节级索引托管规程（按需唤醒）】',
    '用户正在请求整理/拆分个人规则或将个人环境文档接入天工节级索引，请严格按 4 步执行（严禁未经确认直接改写手写全局规则）：',
    '1. 核对下方实时确定性体检账单（如需完整明细可运行 `node "<PLUGIN_ROOT>/dist/personal-rules-audit-cli.mjs" --text`）；',
    '2. 先向用户展示「四栏拆分预览表」并等待拍板：① 保留在极简通用常驻核（<=50 行）；② 独立留给各宿主的薄适配层（消灭先加载再覆写）；③ 下沉到 `~/.tiangong/personal/rules/*.md` 的情景规则分片（可附轻量 `<!-- tg: keywords=...; paths=...; commands=... -->`）；④ 保留原位或拆主题、以 `pointer` 敏感指针模式登记进 `~/.tiangong/config.json` `personalDocs.sources` 的重型环境档案；',
    '3. 用户确认后再动原文件：先在 `~/.tiangong/backups/` 落时间戳备份，再执行拆分落盘与登记，绝不丢失原条款；',
    '4. 完成后重跑 `personal-rules-audit-cli.mjs --text` 核验常驻展开体积下降、0 跨宿主污染、目标文档全部纳入节级索引。',
    '',
    summaryText
  ].join('\n');
}
const UI_CRAFT_SLASH_RE = /(?:^|[\s(（【\[])\/ui-craft(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const SCULTA_SLASH_RE = /(?:^|[\s(（【\[])\/sculta(?:-3d)?(?=$|[\s.,;:!?，。；：！？)）】\]])/i;
const UI_CRAFT_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_PKG_JSON_BYTES = 256 * 1024;

const UI_READ_SINGLE_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item'
]);

const UI_READ_MULTI_TOOLS = new Set([
  'read_files',
  'read_multiple_files',
  'mcp_agy-fast_fast_read_files',
  'fast_read_files',
  'mcp__agy-fast__fast_read_files'
]);

const UI_DIRECT_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch'
]);

const UI_BATCH_EDIT_TOOLS = new Set([
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const RESEARCH_EXPLORE_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read_files',
  'read_multiple_files',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_files',
  'mcp_agy-fast_fast_batch_search',
  'fast_batch_search',
  'mcp__agy-fast__fast_batch_search',
  'mcp_agy-fast_fast_quick_outline',
  'fast_quick_outline',
  'mcp__agy-fast__fast_quick_outline',
  'mcp_agy-fast_fast_read_slices',
  'fast_read_slices',
  'mcp__agy-fast__fast_read_slices',
  'mcp_agy-fast_fast_read_files',
  'fast_read_files',
  'mcp__agy-fast__fast_read_files'
]);

const RESEARCH_EXPLORE_CALL_THRESHOLD = 8;
const RESEARCH_UNIQUE_FILE_THRESHOLD = 6;
const CODEGRAPH_EXCLUDED_SUBAGENTS = new Set(['browser', 'desktop', 'tiangong:desktop', 'tiangong-desktop:desktop', 'image-generator', 'image_generator']);
const DESKTOP_GUI_ACTION_RE = /(?:帮我|给我|请帮|请直接|自动|模拟|点击|点一下|操作|操控|驱动|控制|打开|启动|切换|截屏|抓取|填入|输入|验收|实测|\b(?:click|operate|automate|drive|control|launch|inspect)\b)/i;
const DESKTOP_GUI_EXPLICIT_RE = /(?:\bcua[-_]driver\b|desktop\s*子代理|桌面\s*GUI\s*(?:操控|操作|自动化|子代理))/i;
const DESKTOP_GUI_TARGET_RE = /(?:桌面软件|桌面应用|本地软件|本地客户端|原生(?:桌面)?(?:软件|应用|窗口|客户端)|客户端窗口|Windows\s*(?:软件|应用|桌面程序|客户端)|上位机(?:软件|界面|窗口)|游戏(?:窗口|画面|客户端)|(?:WPF|WinForms|UWP|WinUI|Qt|Electron)\s*(?:窗口|界面|客户端|桌面程序)|(?:Unity|Unreal|Blender|Photoshop|Figma\s*桌面|微信客户端|企微客户端|钉钉客户端)\s*(?:窗口|界面|编辑器|菜单|按钮))/i;
const DESKTOP_GUI_WEB_ONLY_RE = /(?:网页|浏览器|\b(?:localhost|127\.0\.0\.1|https?:\/\/|chrome|edge|firefox|browser|webpage|playwright|puppeteer|web\s*app)\b)/i;
const DESKTOP_GUI_CODE_ONLY_RE = /(?:写代码|改代码|重构|新增接口|写单测|单元测试|建表|写\s*SQL|设计方案|停在方案|讨论一下)/i;

function hasDesktopGuiIntent(lastUserInput) {
  const raw = String(lastUserInput || '').trim();
  if (!raw) return false;
  if (isReadOnlyDiscussionOrQuestion(raw)) return false;
  const stripped = stripCodeBlocksAndInlineCode(raw).trim();
  if (!stripped) return false;
  if (DESKTOP_GUI_EXPLICIT_RE.test(stripped) && DESKTOP_GUI_ACTION_RE.test(stripped)) {
    return !DESKTOP_GUI_CODE_ONLY_RE.test(stripped);
  }
  if (!DESKTOP_GUI_ACTION_RE.test(stripped)) return false;
  if (!DESKTOP_GUI_TARGET_RE.test(stripped)) return false;
  if (DESKTOP_GUI_WEB_ONLY_RE.test(stripped) && !DESKTOP_GUI_EXPLICIT_RE.test(stripped)) return false;
  if (DESKTOP_GUI_CODE_ONLY_RE.test(stripped)) return false;
  return true;
}
const RESEARCH_NO_DELEGATION_RE = /(?:(?:仅|只|用|按|走|坚持)\s*单会话|单会话(?:完成|实现|推进|直接做|自己做|搞定|处理)|单人完成|(?:禁(?:止)?|不要|不许|不得|不|别|勿|无需)\s*(?:派工|派人|分工|委派|开蜂群|(?:使用|用|开|启用|调用)?(?:子代理|子会话|蜂群|\s*\/swarm\b))|\b(?:no\s+(?:delegation|subagents?|swarm)|single[- ]session\s+only|do not delegate)\b)/i;

const UI_INTENT_ACTION_RE = /(?:做|改|修改|改造|重构|重写|加|新增|添加|写|编写|开发|实现|搭建|打造|优化|重做|修|修复|完善|打磨|升级|调整|美化|排版|设计|体检|精修|补齐|补全|换肤|适配|对齐|落地|\b(?:build|create|make|add|edit|update|fix|refactor|redesign|polish|optimize|style|implement|design|adjust|improve)\b)/i;
const UI_STRONG_OBJECT_RE = /(?:页面|界面|前端|组件|弹窗|模态框|对话框|抽屉|看板|大屏|样式|布局|交互|手感|丝滑|模板味|侧边栏|导航栏|动效|动画|暗黑模式|深色模式|主题色|企微|(?<![A-Za-z0-9_])(?:HUD|CSS|SCSS|Less|Vue|React|Svelte|Astro|Tailwind|PWA)(?![A-Za-z0-9_])|\.(?:tsx|jsx|vue|svelte|css|scss|sass|less)\b|\b(?:frontend|ui|ux|component|modal|drawer|dialog|sidebar|navbar|layout|styling|webpage)\b)/i;
const UI_CONTEXT_OBJECT_RE = /(?:列表|表格|筛选|表单|面板|导航|菜单|按钮|卡片|页签|标签页|工作台|控制台|仪表盘)/i;
const UI_NON_EDIT_DISCUSSION_RE = /(?:什么是|啥是|是什么|怎么看|怎么理解|如何评价|怎么评价|怎么写|如何写|怎么配|如何配置|怎么触发|如何触发|怎么判定|如何判定|讨论一下|探讨一下|聊一聊|聊聊|仅评估|只评估|先评估|仅分析|只分析|仅调研|只调研|是否可行|可行吗|要不要改|该不该|值不值得|停在方案|不要动手|先不动手|不动手|别写代码|不要写代码|别改代码|不要改代码|先不改|不改代码|\b(?:what\s+is|how\s+does|discuss|evaluate\s+only|read[- ]?only)\b)/i;
const UI_PURE_QUESTION_LEAD_RE = /^(?:请问|想问|问下|问一下|请教|为什么|如何|怎么|怎样|能否说明|能不能解释|解释一下|科普一下|介绍一下|介绍下|\s*what\s+|\s*why\s+|\s*how\s+)/i;
const UI_IMPERATIVE_DO_RE = /(?:帮我|给我|请帮|请直接|直接|动手|落地|立刻|马上|顺便帮我|帮着)/;
const UI_DOCS_HTML_RE = /(?:^|[\s`'"(（【\[/\\])docs[\\/][^\s`'"]*\.html?(?=$|[\s`'",.;:!?，。；：！？)）】\]])/i;
const UI_BACKEND_TECH_RE = /(?:后端|服务端|数据库|建表|存储过程|迁移脚本|后台服务|定时任务|单元测试|命令行|SqlSugar|EF\s*Core|Dapper|Controller|Repository|BackgroundService|OPC\s*UA|Modbus|\b(?:sql|plc|api|cli|tcp|udp|grpc|orm|redis|mysql|postgres|sqlite|dotnet)\b)/i;
// 游戏 MOD 汉化、文本本地化词条与语言包任务：常含泛词“UI/界面”，但无具体 Web 前端/组件/交互/HUD 信号时不应唤醒 UI Craft
const UI_NON_WEB_LOCALIZATION_RE = /(?:UI\s*词条|界面词条|本地化词条|词条(?:汉化|翻译|校对|润色|批量|提取)|(?:游戏|创意工坊|(?<![A-Za-z0-9_])mod(?![A-Za-z0-9_]))[^\r\n，。！？]{0,14}(?:汉化|本地化|翻译|语言包|词条|词典|补丁)|(?:汉化|本地化|翻译)[^\r\n，。！？]{0,14}(?:词条|词典|语言包|补丁|底图|贴图|游戏|(?<![A-Za-z0-9_])mod(?![A-Za-z0-9_]))|\bmod\.json\b)/i;
const UI_WEB_CONCRETE_SIGNAL_RE = /(?:页面|前端|组件|弹窗|模态框|对话框|抽屉|看板|大屏|样式|布局|侧边栏|导航栏|动效|动画|交互|手感|丝滑|模板味|暗黑模式|深色模式|主题色|企微|表格|表单|筛选|控制台|工作台|仪表盘|菜单|按钮|面板|页签|标签页|(?<![A-Za-z0-9_])(?:HUD|CSS|SCSS|Less|Vue|React|Svelte|Astro|Tailwind|PWA)(?![A-Za-z0-9_])|\b(?:frontend|component|modal|drawer|dialog|sidebar|navbar|layout|styling|webpage)\b)/i;

const SCULTA_ACTION_RE = /(?:做|建|生成|建模|设计|修改|改造|调整|导出|渲染|出图|打样|画一个|画个|建一个|建个|做个|做一个|拼一个|转成|转换为|输出|切片|校验|检查|\b(?:build|create|make|model|generate|export|render|draw|design|edit|modify|inspect|lint|extrude|bevel)\b)/i;
const SCULTA_STRONG_OBJECT_RE = /(?:3D\s*模型|三维模型|3D\s*建模|三维建模|CAD\s*建模|参数化建模|实体建模|硬表面|机械件|结构件|机构件|法兰|齿轮|螺纹|水密网格|布尔运算|四视图|工程蓝图|\bsculta(?:-3d|-pipe)?\b|\.(?:sculta|forma)\b)/i;
const SCULTA_CONTEXT_PART_RE = /(?:支架|机架|壳体|外壳|箱体|载具)/i;
const SCULTA_3D_CONTEXT_RE = /(?:3D|三维|CAD|建模|模型|水密|布尔|四视图|蓝图|sculta|\.(?:sculta|forma|glb|stl|3mf|step|stp)\b)/i;
const SCULTA_EXPORT_FORMAT_RE = /(?:\.(?:glb|stl|3mf)\b|\b(?:glb|stl|3mf|step)\s*(?:模型|文件|导出|资产))/i;
const SCULTA_AMBIGUOUS_FORMAT_RE = /\.(?:step|stp|obj)\b/i;
const SCULTA_BUILD_OR_TEST_EXCLUDE_RE = /(?:编译|链接|linker|cmake|gcc|clang|msvc|msbuild|cargo|测试步骤|测试用例|工作流步骤|pipeline)/i;
const SCULTA_ENGINE_OR_ORGANIC_EXCLUDE_RE = /(?:shader|着色器|轨道控制|OrbitControls|Raycast|射线检测|骨骼动画|蒙皮|角色雕刻|生物雕刻|贴图烘焙|粒子系统|加载\s*(?:glb|gltf|模型)|材质球|MonoBehaviour|Update\s*\(|Three\.?js\s*(?:场景|相机|灯光|动画)|Unity\s*(?:脚本|场景|动画|碰撞))/i;
const SCULTA_BACKEND_EXCLUDE_RE = /(?:后端|服务端|数据库|建表|点位表|存储过程|调度状态机|后台服务|定时任务|单元测试|SqlSugar|EF\s*Core|Dapper|Controller|Repository|OPC\s*UA|Modbus|\b(?:sql|plc|wcs|wms|api|tcp|udp|grpc|orm|redis|mysql|postgres|sqlite|dotnet)\b)/i;

function stripCodeBlocksAndInlineCode(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

function stripFencedCodeBlocks(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ');
}

function hasFrontendPathToken(text) {
  return (String(text || '').match(/[A-Za-z0-9_.:\/\\-]+\.[A-Za-z0-9]+/g) || [])
    .some((tok) => isFrontendUiPath(tok));
}

/** 只识别当轮用户直接发出的协作指令，明确禁止派工优先。 */
export function hasSwarmSlashCommand(lastUserInput) {
  return hasUserDirective(lastUserInput, '/swarm', { veto: NO_DELEGATION });
}

function hasScultaPathToken(text) {
  return (String(text || '').match(/[A-Za-z0-9_.:\/\\-]+\.[A-Za-z0-9]+/g) || [])
    .some((tok) => isSculta3dPath(tok));
}

/**
 * 检测用户输入正文是否包含独立的 /sculta-3d 或 /sculta 斜杠指令
 */
export function hasSculta3dSlashCommand(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  return SCULTA_SLASH_RE.test(stripCodeBlocksAndInlineCode(lastUserInput));
}

/**
 * 判断用户输入（首轮 invocationNum === 0）是否表达了硬表面/CAD 3D 建模意图
 * - 排除纯讨论/问答/评估，排除纯引擎脚本（Shader/相机/加载器）与有机角色雕刻/蒙皮，避免非建模会话误唤醒
 */
export function hasSculta3dIntent(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return false;
  const body = stripFencedCodeBlocks(lastUserInput).trim();
  const strippedBody = stripCodeBlocksAndInlineCode(lastUserInput).trim();
  if (!body || !strippedBody) return false;
  if (isReadOnlyDiscussionOrQuestion(lastUserInput)) return false;

  const hasScultaFile = hasScultaPathToken(body);
  // 含引擎脚本/着色器/骨骼雕刻词时（除非明确操作 .sculta 源文件）排除，防止"用 Three.js 给 sculta 导出的 model.glb 加 OrbitControls"误触发
  if (!hasScultaFile && SCULTA_ENGINE_OR_ORGANIC_EXCLUDE_RE.test(strippedBody)) {
    return false;
  }

  const hasExplicitSculta = /\bsculta(?:-3d|-pipe)?\b/i.test(strippedBody) || hasScultaFile;
  if (hasExplicitSculta && (SCULTA_ACTION_RE.test(strippedBody) || hasScultaFile)) {
    return true;
  }

  if (!SCULTA_ACTION_RE.test(strippedBody)) return false;

  const hasStrong3d = SCULTA_STRONG_OBJECT_RE.test(strippedBody);
  const hasContextPart = SCULTA_CONTEXT_PART_RE.test(strippedBody) && SCULTA_3D_CONTEXT_RE.test(body);
  const hasUnambiguousFormat = SCULTA_EXPORT_FORMAT_RE.test(body);
  const hasAmbiguousFormat = SCULTA_AMBIGUOUS_FORMAT_RE.test(body) && !SCULTA_BUILD_OR_TEST_EXCLUDE_RE.test(strippedBody);
  if (!hasStrong3d && !hasContextPart && !hasUnambiguousFormat && !hasAmbiguousFormat) return false;

  // 排除工业后端/WCS/SQL 语境（如"建一个机架点位表 SQL"、"修改 WCS 载具调度状态机"），除非带有强 3D 建模/格式信号
  if (SCULTA_BACKEND_EXCLUDE_RE.test(strippedBody) && !hasUnambiguousFormat && !/(?:3D|三维|CAD|水密|布尔|建模|四视图|sculta)/i.test(strippedBody)) {
    return false;
  }

  // 仅提到常见机械/工业词但无任何 3D/CAD/模型/导出格式上下文时防误判（如"修一下外壳样式 CSS"）
  if (!hasUnambiguousFormat && UI_STRONG_OBJECT_RE.test(strippedBody) && !/(?:3D|三维|CAD|水密|布尔|建模|四视图|蓝图)/i.test(strippedBody)) {
    return false;
  }

  return true;
}

/**
 * 检测用户输入正文是否包含独立的 /ui-craft 斜杠指令（先剥离代码块与行内反引号防讨论误触发）
 */
export function hasUiCraftSlashCommand(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  return UI_CRAFT_SLASH_RE.test(stripCodeBlocksAndInlineCode(lastUserInput));
}

function isReadOnlyDiscussionOrQuestion(lastUserInput) {
  const strippedBody = stripCodeBlocksAndInlineCode(String(lastUserInput || '')).trim();
  if (!strippedBody) return false;
  if (UI_NON_EDIT_DISCUSSION_RE.test(strippedBody)) return true;
  // 纯疑问句（如"如何优化 React 组件渲染？"）无动手指令时排除
  if (UI_PURE_QUESTION_LEAD_RE.test(strippedBody) && /[？?]\s*$/.test(strippedBody) && !UI_IMPERATIVE_DO_RE.test(strippedBody)) {
    return true;
  }
  return false;
}

/**
 * 判断用户输入（首轮 invocationNum === 0）是否表达了前端界面/交互改造意图
 * - 强对象词与动作词先剥离行内反引号防讨论误触发（同时保留反引号前端文件名的识别）
 * - 排除纯问答/讨论/仅评估等非动手请求，以及纯后端/PLC/SQL 无强前端信号请求
 */
export function hasFrontendUiIntent(lastUserInput) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return false;
  const body = stripFencedCodeBlocks(lastUserInput).trim();
  const strippedBody = stripCodeBlocksAndInlineCode(lastUserInput).trim();
  if (!body || !strippedBody) return false;
  if (isReadOnlyDiscussionOrQuestion(lastUserInput)) return false;

  const isDocsHtmlOnly = UI_DOCS_HTML_RE.test(body) &&
    !/(?:组件|弹窗|抽屉|Vue|React|企微|HUD|前端|侧边栏)/i.test(strippedBody);
  if (isDocsHtmlOnly) return false;

  if (!UI_INTENT_ACTION_RE.test(strippedBody)) return false;

  const hasStrongUi = UI_STRONG_OBJECT_RE.test(strippedBody);
  const hasContextUi = UI_CONTEXT_OBJECT_RE.test(strippedBody);
  const hasFrontendPath = hasFrontendPathToken(body);
  if (!hasStrongUi && !hasContextUi && !hasFrontendPath) return false;

  // 含明显后端/PLC/SQL 词且缺少强前端词（如"优化订单列表查询 SQL"）时，排除不误唤醒
  if (!hasStrongUi && !hasFrontendPath && UI_BACKEND_TECH_RE.test(strippedBody)) return false;

  // 非前端游戏 MOD / 汉化 / 文本词条类请求仅含泛词“UI/界面”而无明确 Web 前端/交互/HUD/文件路径信号时，排除不误唤醒（两正则统一基于 body 对称匹配）
  if (!hasFrontendPath && UI_NON_WEB_LOCALIZATION_RE.test(body) && !UI_WEB_CONCRETE_SIGNAL_RE.test(body)) {
    return false;
  }

  return true;
}

function resolvePluginRootDir() {
  const envRoot = String(process.env.PLUGIN_ROOT || process.env.AGY_PLUGIN_ROOT || '').trim();
  if (
    envRoot &&
    (existsSync(join(envRoot, 'plugin.json')) || existsSync(join(envRoot, 'skills', 'ui-craft', 'SKILL.md')))
  ) {
    return envRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = resolve(here, '..');
    if (existsSync(join(parent, 'plugin.json'))) return parent.replace(/\\/g, '/');
    const repoRoot = resolve(here, '../../..');
    if (existsSync(join(repoRoot, 'plugin.json'))) return repoRoot.replace(/\\/g, '/');
  } catch {
    // 忽略探测异常
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong').replace(/\\/g, '/');
}

/**
 * 解析 ui-craft 技能文档精确路径（正斜杠；优先插件根目录，兜底用户插件安装目录）
 */
export function resolveUiCraftSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/ui-craft/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'ui-craft', 'SKILL.md').replace(/\\/g, '/');
}

/**
 * 解析 sculta-3d 技能文档精确路径（正斜杠；优先插件根目录，兜底用户插件安装目录）
 */
export function resolveSculta3dSkillPath() {
  const root = resolvePluginRootDir();
  const candidate = `${root}/skills/sculta-3d/SKILL.md`;
  if (existsSync(candidate)) return candidate;
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'skills', 'sculta-3d', 'SKILL.md').replace(/\\/g, '/');
}

function collectWorkspaceRoots(payload) {
  const raw = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) raw.push(p.trim());
    }
  }
  if (typeof payload?.workspaceRoot === 'string' && payload.workspaceRoot.trim()) {
    raw.push(payload.workspaceRoot.trim());
  }
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    raw.push(payload.cwd.trim());
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    try {
      const abs = resolve(item);
      const key = abs.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (existsSync(abs)) out.push(abs);
      if (out.length >= 4) break;
    } catch {
      // 忽略无效工作区路径
    }
  }
  return out;
}

export function findProjectDesignSystemPath(workspaceRoots) {
  for (const root of workspaceRoots || []) {
    try {
      const found = resolveDesignSystemPath(root);
      if (found) return found.replace(/\\/g, '/');
    } catch {
      // Fail-Open
    }
  }
  return '';
}

function readRootPackageMeta(workspaceRoot) {
  try {
    const pkgPath = join(workspaceRoot, 'package.json');
    if (!existsSync(pkgPath)) return null;
    const st = statSync(pkgPath);
    if (!st.isFile() || st.size > MAX_PKG_JSON_BYTES) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 基于用户提示词、已读取前端路径与工作区根级配置轻量预判 4 套 Preset（零深层目录遍历）
 */
export function detectUiCraftPreset({ workspaceRoots = [], lastUserInput = '', matchedUiPaths = [] } = {}) {
  const promptAndPaths = `${String(lastUserInput || '')}\n${(matchedUiPaths || []).join('\n')}`;

  if (/(?:游戏|血条|小地图|背包|技能栏|局内|关卡|战斗界面|renderer\/|(?<![A-Za-z0-9_])(?:hud|phaser|pixi|three\.?js|unity|godot|ck3)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return '游戏HUD';
  }
  if (/(?:企微|企业微信|移动端|手机端|\bh5\b|\bpwa\b|底部导航|触控|mobile\/|(?<![A-Za-z0-9_])(?:wecom|wxwork|vant|nutui|taro|uni-app)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return '企微移动PWA';
  }
  if (/(?:ai\s*(?:工具|助手|对话|工作台)|控制台|调试台|对话流|提示词|token\s*看板|console\/|(?<![A-Za-z0-9_])(?:copilot|agent|llm|mcp|sidecar|devtools)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return 'AI工具与控制台';
  }
  if (/(?:b端|后台管理|管理后台|\b(?:erp|wms|wcs|mes|saas)\b|审批流|台账|(?<![A-Za-z0-9_])(?:workbench|backoffice|echarts)(?![A-Za-z0-9_]))/i.test(promptAndPaths)) {
    return 'B端PC';
  }

  for (const root of workspaceRoots) {
    try {
      if (existsSync(join(root, 'project.godot')) || existsSync(join(root, 'ProjectSettings'))) {
        return '游戏HUD';
      }
    } catch {
      // Fail-Open
    }

    const pkg = readRootPackageMeta(root);
    if (pkg) {
      const deps = [
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...Object.keys(pkg.peerDependencies || {})
      ].join(' ').toLowerCase();
      const metaText = `${String(pkg.name || '')} ${String(pkg.description || '')} ${Array.isArray(pkg.keywords) ? pkg.keywords.join(' ') : ''}`.toLowerCase();

      if (/(?:phaser|pixi\.js|@pixi\/|three|babylonjs|kaboom|kaplay|excalibur|playcanvas|cocos)/i.test(deps) || /\b(?:game|hud|rpg|rts)\b/i.test(metaText)) {
        return '游戏HUD';
      }
      if (/(?:@wecom\/|wecom|wxwork|weixin-js-sdk|vant|@vant\/|nutui|@nutui\/|antd-mobile|tdesign-mobile|varlet|@tarojs\/|@dcloudio\/|vite-plugin-pwa|workbox)/i.test(deps) || /\b(?:wecom|wxwork|pwa|mobile|h5)\b/i.test(metaText)) {
        return '企微移动PWA';
      }
      if (/(?:@anthropic-ai\/|@google\/genai|@google\/generative-ai|openai|@ai-sdk\/|langchain|@modelcontextprotocol\/|monaco-editor|xterm|reactflow|@xyflow\/)/i.test(deps) || /\b(?:ai|agent|copilot|assistant|llm|mcp|devtools|console|sidecar)\b/i.test(metaText)) {
        return 'AI工具与控制台';
      }
      if (/(?:antd|@ant-design\/|element-plus|element-ui|naive-ui|@arco-design\/|tdesign-vue|tdesign-react|vuetify|quasar|vxe-table|@tanstack\/react-table|ag-grid|echarts)/i.test(deps) || /\b(?:admin|erp|wms|wcs|mes|crm|oa|dashboard|backoffice|workbench)\b/i.test(metaText)) {
        return 'B端PC';
      }
    }

    try {
      if (existsSync(join(root, 'manifest.webmanifest'))) {
        return '企微移动PWA';
      }
      if (existsSync(join(root, 'mcp_config.json'))) {
        return 'AI工具与控制台';
      }
    } catch {
      // Fail-Open
    }
  }

  return 'B端PC';
}

function resolveMaybeRelativePath(rawPath, cwd) {
  const p = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!p) return '';
  const rawCwd = String(cwd || '').trim().replace(/\\/g, '/');
  const cleanCwd = rawCwd === '/' ? '/' : rawCwd.replace(/\/+$/, '');
  const isAbs = /^[A-Za-z]:\/|^\//.test(p);
  const joined = cleanCwd && !isAbs ? (cleanCwd === '/' ? `/${p}` : `${cleanCwd}/${p}`) : p;
  if (joined.startsWith('//')) {
    return '//' + posix.normalize(joined.slice(2)).replace(/^\/+/, '');
  }
  const driveMatch = /^([A-Za-z]:)(\/.*|$)/.exec(joined);
  if (driveMatch) {
    return `${driveMatch[1]}${posix.normalize(driveMatch[2] || '/')}`;
  }
  return posix.normalize(joined);
}

function collectPathsFromMultiReadArgs(args) {
  const out = [];
  const cwd = unwrapString(args.cwd);
  const rawList = unwrapArray(args.paths ?? args.files ?? args.Paths ?? args.Files);
  for (const item of rawList) {
    if (typeof item === 'string') {
      const p = unwrapString(item);
      if (p) out.push(resolveMaybeRelativePath(p, cwd));
    } else if (item && typeof item === 'object') {
      const p = unwrapString(item.path ?? item.Path ?? item.filePath ?? item.AbsolutePath);
      if (p) out.push(resolveMaybeRelativePath(p, cwd));
    }
  }
  const single = unwrapString(args.Path ?? args.path ?? args.AbsolutePath ?? args.filePath ?? args.file_path);
  if (single) out.push(resolveMaybeRelativePath(single, cwd));
  return out;
}

export function extractMatchedPathsFromToolCall(toolName, rawArgs, pathPredicate) {
  const lower = String(toolName || '').trim().toLowerCase();
  const args = parseToolArgsObject(rawArgs);
  const matched = [];
  let hasWrite = false;
  let hasTruncatedBatchEdit = false;

  if (UI_READ_SINGLE_TOOLS.has(lower) || UI_DIRECT_WRITE_TOOLS.has(lower)) {
    const cwd = unwrapString(args.cwd);
    const p = unwrapString(
      args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile ?? args.File ?? args.file ?? args.file_path ?? args.filePath
    );
    const full = resolveMaybeRelativePath(p, cwd);
    if (full && pathPredicate(full)) {
      matched.push(full);
      if (UI_DIRECT_WRITE_TOOLS.has(lower)) hasWrite = true;
    }
    return { matched, hasWrite, hasTruncatedBatchEdit };
  }

  if (UI_READ_MULTI_TOOLS.has(lower)) {
    for (const p of collectPathsFromMultiReadArgs(args)) {
      if (pathPredicate(p)) matched.push(p);
    }
    return { matched, hasWrite: false, hasTruncatedBatchEdit };
  }

  if (UI_BATCH_EDIT_TOOLS.has(lower)) {
    if (unwrapBool(args.dryRun)) return { matched, hasWrite: false, hasTruncatedBatchEdit };
    const cwd = unwrapString(args.cwd);
    const edits = unwrapArray(args.edits);
    if (edits.length > 0) {
      for (const item of edits) {
        if (!item || typeof item !== 'object') continue;
        const p = unwrapString(item.path ?? item.Path ?? item.filePath);
        const full = resolveMaybeRelativePath(p, cwd);
        if (full && pathPredicate(full)) matched.push(full);
      }
      hasWrite = matched.length > 0;
    } else if (typeof args.edits === 'string' && args.edits.trim()) {
      const parsed = extractPathsFromTruncatedEdits(args.edits, cwd);
      if (parsed.length > 0) {
        for (const p of parsed) {
          if (pathPredicate(p)) matched.push(p);
        }
        hasWrite = matched.length > 0;
      } else {
        hasTruncatedBatchEdit = true;
      }
    }
    return { matched, hasWrite, hasTruncatedBatchEdit };
  }

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName);
    const innerArgs = parseToolArgsObject(args.Arguments ?? args.arguments);
    if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
      if (!unwrapBool(innerArgs.dryRun)) {
        const cwd = unwrapString(innerArgs.cwd);
        for (const item of unwrapArray(innerArgs.edits)) {
          const p = unwrapString(item?.path ?? item?.Path ?? item?.filePath);
          const full = resolveMaybeRelativePath(p, cwd);
          if (full && pathPredicate(full)) matched.push(full);
        }
        hasWrite = matched.length > 0;
      }
    } else if (/^(?:(?:fast_)?read_files?|read_file|view_file)$/i.test(innerTool)) {
      for (const p of collectPathsFromMultiReadArgs(innerArgs)) {
        if (pathPredicate(p)) matched.push(p);
      }
    }
  }

  return { matched, hasWrite, hasTruncatedBatchEdit };
}

function readCurrentTurnContext(payload, ctx) {
  try {
    const transcriptPath = resolveTranscriptPath(payload, { appDataDir: ctx?.appDataDir });
    if (!transcriptPath) return { entries: [], turnAnchor: '', userStepIndex: -1 };
    const entries = readTranscriptTailEntries(transcriptPath, UI_CRAFT_TRANSCRIPT_TAIL_BYTES);
    if (entries.length === 0) return { entries: [], turnAnchor: '', userStepIndex: -1 };
    let lastUserIdx = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
        lastUserIdx = i;
        break;
      }
    }
    const userStepRaw = lastUserIdx >= 0 ? Number(entries[lastUserIdx]?.step_index) : NaN;
    const userStepIndex = lastUserIdx >= 0
      ? (Number.isFinite(userStepRaw) ? userStepRaw : lastUserIdx)
      : -1;
    // 仅当 USER_INPUT 仍在尾窗内时用其步骤+时间锚定；超出 512KB 尾窗时改为基于 lastUserInput 的稳定指纹，防 entries[0] 随滑窗漂移导致每步重复提醒
    const turnAnchor = lastUserIdx >= 0
      ? `${entries[lastUserIdx].step_index ?? lastUserIdx}:${entries[lastUserIdx].created_at || ''}`
      : `tail:${hashText(String(payload?.lastUserInput || '').trim())}`;
    return {
      entries: lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries,
      turnAnchor,
      userStepIndex
    };
  } catch {
    return { entries: [], turnAnchor: '', userStepIndex: -1 };
  }
}

function collectResearchExplorePaths(toolName, rawArgs) {
  const lower = String(toolName || '').trim().toLowerCase();
  const args = parseToolArgsObject(rawArgs);
  const paths = [];
  const cwd = unwrapString(args.cwd);

  if (UI_READ_SINGLE_TOOLS.has(lower)) {
    const p = unwrapString(
      args.Path ?? args.path ?? args.AbsolutePath ?? args.TargetFile ?? args.File ?? args.file ?? args.file_path ?? args.filePath
    );
    const full = resolveMaybeRelativePath(p, cwd);
    if (full) paths.push(full);
    return paths;
  }

  if (
    UI_READ_MULTI_TOOLS.has(lower) ||
    lower === 'quick_outline' ||
    lower === 'mcp_agy-fast_fast_quick_outline' ||
    lower === 'fast_quick_outline' ||
    lower === 'mcp__agy-fast__fast_quick_outline'
  ) {
    return collectPathsFromMultiReadArgs(args);
  }

  if (
    lower === 'read_slices' ||
    lower === 'mcp_agy-fast_fast_read_slices' ||
    lower === 'fast_read_slices' ||
    lower === 'mcp__agy-fast__fast_read_slices'
  ) {
    for (const p of unwrapArray(args.outlines)) {
      const full = resolveMaybeRelativePath(unwrapString(p), cwd);
      if (full) paths.push(full);
    }
    for (const item of unwrapArray(args.slices)) {
      const full = resolveMaybeRelativePath(unwrapString(item?.path ?? item?.Path), cwd);
      if (full) paths.push(full);
    }
    for (const rangeSpec of unwrapArray(args.lineRanges)) {
      const raw = unwrapString(rangeSpec);
      const colonIdx = raw.lastIndexOf(':');
      const p = colonIdx > 1 ? raw.slice(0, colonIdx) : raw;
      const full = resolveMaybeRelativePath(p, cwd);
      if (full) paths.push(full);
    }
    return paths;
  }

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName).toLowerCase();
    const innerArgs = parseToolArgsObject(args.Arguments ?? args.arguments);
    if (/^(?:(?:fast_)?(?:read_files?|quick_outline|read_slices)|read_file|view_file)$/.test(innerTool)) {
      return collectResearchExplorePaths(innerTool, innerArgs);
    }
  }

  return paths;
}

/**
 * 统计主会话本轮的只读探索强度，用于通道 G 调研隔离防膨胀轻提醒
 */
export function analyzeTurnResearchExploration(turnEntries) {
  const uniqueFiles = new Set();
  let exploreCallCount = 0;
  let hasResearchSubagent = false;
  let hasCodegraphCall = false;

  if (!Array.isArray(turnEntries) || turnEntries.length === 0) {
    return { exploreCallCount: 0, uniqueFileCount: 0, hasResearchSubagent: false, hasCodegraphCall: false };
  }

  for (const entry of turnEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (String(entry.type || '').toUpperCase() !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    for (const tc of entry.tool_calls) {
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const lower = String(tc.name).trim().toLowerCase();
      const args = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);

      if (lower === 'invoke_subagent') {
        const t = unwrapString(args.TypeName ?? args.typeName).trim().toLowerCase();
        const prompt = unwrapString(args.Prompt ?? args.prompt).trim();
        if (t === 'research' || (t === 'self' && /^\[readonly\][ \t]*\r?\n\S/.test(prompt))) {
          hasResearchSubagent = true;
        }
        continue;
      }

      if (lower.includes('codegraph')) {
        hasCodegraphCall = true;
        continue;
      }

      if (lower === 'call_mcp_tool') {
        const srv = unwrapString(args.ServerName ?? args.serverName).toLowerCase();
        const inner = unwrapString(args.ToolName ?? args.toolName).toLowerCase();
        if (srv === 'codegraph' || inner.startsWith('codegraph_')) {
          hasCodegraphCall = true;
          continue;
        }
        if (/^(?:(?:fast_)?(?:batch_search|quick_outline|read_slices|read_files?)|read_file|view_file)$/.test(inner)) {
          exploreCallCount += 1;
          for (const p of collectResearchExplorePaths(lower, args)) {
            uniqueFiles.add(p.replace(/\\/g, '/').toLowerCase());
          }
        }
        continue;
      }

      if (RESEARCH_EXPLORE_TOOLS.has(lower)) {
        exploreCallCount += 1;
        for (const p of collectResearchExplorePaths(lower, args)) {
          uniqueFiles.add(p.replace(/\\/g, '/').toLowerCase());
        }
      }
    }
  }

  return {
    exploreCallCount,
    uniqueFileCount: uniqueFiles.size,
    hasResearchSubagent,
    hasCodegraphCall
  };
}

/**
 * 信号 B：基于当轮 transcript 尾部（复用已读条目避免重复 IO），检测本轮是否读/写了命中 pathPredicate 的文件
 */
function detectTurnFileTrailFromEntries(turnEntries, pathPredicate) {
  try {
    if (!Array.isArray(turnEntries) || turnEntries.length === 0) return { matched: [], hasWrite: false };
    const matched = [];
    const seen = new Set();
    let hasWrite = false;
    let pendingTruncatedBatchEdits = 0;

    const pushPath = (p) => {
      const key = String(p || '').replace(/\\/g, '/').toLowerCase();
      if (!key || seen.has(key)) return;
      seen.add(key);
      if (matched.length < 12) matched.push(p);
    };

    for (const entry of turnEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const typeUpper = String(entry.type || '').toUpperCase();

      if (
        pendingTruncatedBatchEdits > 0 &&
        typeUpper === 'GENERIC' &&
        typeof entry.content === 'string' &&
        entry.content.includes('Applied edits to ')
      ) {
        pendingTruncatedBatchEdits -= 1;
        for (const p of extractAppliedEditPathsFromGeneric(entry.content)) {
          if (pathPredicate(p)) {
            pushPath(p);
            hasWrite = true;
          }
        }
        continue;
      }

      if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== 'object' || !tc.name) continue;
        const res = extractMatchedPathsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input, pathPredicate);
        if (res.hasTruncatedBatchEdit) pendingTruncatedBatchEdits += 1;
        if (res.hasWrite) hasWrite = true;
        for (const p of res.matched) {
          pushPath(p);
        }
      }
    }
    return { matched, hasWrite };
  } catch {
    return { matched: [], hasWrite: false };
  }
}

function isLowQuotaProtectedForUiCraft(conversationId, ctx, lastUserInput, quotaSnapshot = null, modelName = '') {
  try {
    const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
    const qg = settings?.modules?.quotaGuard;
    if (!qg?.quota?.enabled) return false;
    if (hasEscapeHatch(lastUserInput, '#continue')) return false;
    const quota = quotaSnapshot ?? readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    const isByokExempt = Boolean(quota?.byok?.active) && !isThirdPartyModel(String(modelName || ''));
    if (isByokExempt) return false;
    return isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true });
  } catch {
    return false;
  }
}

function buildUiCraftInjectText({
  skillPath,
  preset,
  designSystemPath = '',
  signal = 'intent',
  compacted = false
}) {
  const signalLabels = {
    command: '显式指令 /ui-craft',
    intent: '前端意图',
    file_trail: '前端文件轨迹',
    compaction: '压缩恢复'
  };
  const header = compacted
    ? `【天工压缩后锚点重注·UI Craft】（推荐 Preset：${preset}）前端交互工艺规范请按需 read_file：${skillPath}`
    : `【天工 UI Craft 唤醒】（信号：${signalLabels[signal] || '自动唤醒'} | 推荐 Preset：${preset}）前端交互工艺规范请按需 read_file：${skillPath}`;
  const lines = [header];
  if (designSystemPath) {
    lines.push(`- 项目设计系统（优先遵循）：${designSystemPath}`);
  }
  lines.push(
    `- 技能分工：基础交互原语/间距层级/状态反馈按 ui-craft（${preset}）直接落地；复杂原生 Web API 按需查 modern-web-guidance。`,
    '- 如本轮仅做纯后端逻辑或临时跳过前端工艺提示，请在消息中附带 #skip-ui-craft。'
  );
  return lines.join('\n');
}

function buildSculta3dInjectText({
  skillPath,
  signal = 'intent',
  compacted = false
}) {
  const signalLabels = {
    command: '显式指令 /sculta-3d',
    intent: '3D 建模意图',
    file_trail: '.sculta 文件轨迹',
    compaction: '压缩恢复'
  };
  const header = compacted
    ? `【天工压缩后锚点重注·Sculta 3D】无头 3D 硬表面建模规范请按需 read_file：${skillPath}`
    : `【天工 Sculta 3D 唤醒】（信号：${signalLabels[signal] || '自动唤醒'}）无头 3D 硬表面建模规范请按需 read_file：${skillPath}`;
  return [
    header,
    '- 调用方式：优先使用本机原生 `sculta`，未安装则直接运行 `npx -y sculta-3d`（首次建模先跑 `spec` 获取当前语法，导出加 `--strict --critique --scene` 并 `--render` 出图验收）。',
    '- 边界：硬表面/CAD 机械件/参数化装配体与 `.glb/.step/.stl/.3mf` 原型优先走 Sculta；有机角色雕刻或骨骼蒙皮动画退回 Blender（单次跳过请附带 #skip-3d）。'
  ].join('\n');
}

function hashText(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function resolveSafeWorkspaceHash(payload) {
  try {
    const hint = resolveWorkspaceHintFromPayload(payload);
    if (!hint) return '';
    return workspaceHash(hint, { requireExists: false });
  } catch {
    return '';
  }
}

function recordOnDemandInjectSignal(settings, { channel, signal, conversationId, wsHash, dataDir, now }) {
  try {
    const evo = settings?.modules?.quotaGuard?.evolution;
    if (evo?.enabled === false || evo?.frictionCollectionEnabled === false) return;
    appendPendingSignal({
      type: 'inject',
      signalType: 'inject',
      channel,
      conversationId,
      workspaceHash: wsHash,
      target: channel,
      fingerprint: `${channel}:${signal}`,
      payload: { channel, signal },
      ts: now
    }, { dataDir });
  } catch {
    // 注入结果回采严格 Fail-Open，绝不阻断按需注入
  }
}

/**
 * 评估本轮 PreInvocation 是否需要按需注入 Swarm 实时配表或实机流程验证非默认覆写声明
 */
export function evaluateOnDemandConfigInject(payload, ctx, { getHierarchy, quotaSnapshot = null } = {}) {
  const { settings, dataDir, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return null;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  const isChild = Boolean(hierarchy?.self?.isChild);
  const isMonitor = Boolean(hierarchy?.self?.isMonitor);
  const isNarrator = Boolean(hierarchy?.self?.isNarrator);
  const selfKind = String(hierarchy?.self?.kind || '');
  const treeHasActiveSwarm = Boolean(hierarchy?.treeHasActiveSwarm);

  const injectSteps = [];
  let cachedWsHash = null;
  const emitInjectSignal = (channel, signal) => {
    if (cachedWsHash === null) {
      cachedWsHash = resolveSafeWorkspaceHash(payload);
    }
    recordOnDemandInjectSignal(settings, {
      channel,
      signal,
      conversationId,
      wsHash: cachedWsHash,
      dataDir,
      now
    });
  };
  let cachedTurnCtx = null;
  const getTurnContext = () => {
    if (cachedTurnCtx === null) {
      cachedTurnCtx = readCurrentTurnContext(payload, ctx);
    }
    return cachedTurnCtx;
  };
  const getTurnEntries = () => getTurnContext().entries;
  let cachedLowQuotaUiExempt = null;
  const isLowQuotaUiExempt = () => {
    if (cachedLowQuotaUiExempt === null) {
      cachedLowQuotaUiExempt = isLowQuotaProtectedForUiCraft(
        conversationId,
        ctx,
        lastUserInput,
        quotaSnapshot,
        payload?.modelName
      );
    }
    return cachedLowQuotaUiExempt;
  };
  // 通道 A：显式触发 /swarm 或活跃 Swarm 顶层主会话时按需注入实时模型配置表（普通单会话与子成员零打扰）
  const selfAgentLower = String(hierarchy?.self?.agentName || '').trim().toLowerCase();
  if (!isChild) {
    const triggeredByCommand = hasSwarmSlashCommand(lastUserInput);
    const shouldInject = Boolean(triggeredByCommand || treeHasActiveSwarm);
    if (shouldInject) {
      const stateKey = `${conversationId}::onDemandSwarmRoleTable`;
      const prev = getStateKey(stateKey, { dataDir, now });
      const tableText = formatSwarmRoleTableText(settings);
      const fingerprint = hashText(tableText);
      const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
      const compactedSinceLastInject = Boolean(prev) && compactionCount > Number(prev.compactionCount || 0);
      if (!prev || prev.fingerprint !== fingerprint || compactedSinceLastInject) {
        markStateKey(stateKey, { fingerprint, compactionCount }, { dataDir, now });
        const prefixNotice = compactedSinceLastInject
          ? `【天工压缩后锚点重注】检测到本会话已触发第 ${compactionCount} 次上下文压缩，重新注入多成员模型分层配置表：\n`
          : '';
        injectSteps.push({
          systemMessage: {
            systemMessage: `${prefixNotice}${tableText}`
          }
        });
        emitInjectSignal('swarm_role_table', compactedSinceLastInject ? 'compaction' : (triggeredByCommand ? 'command' : 'active_swarm'));
      }
    }
  }

  // 通道 B：实机流程验证非默认开关覆写声明（仅顶层主会话；默认开启态零注入、零写盘）
  if (!isChild) {
    const mode = getLiveVerificationMode(settings);
    const stateKey = `${conversationId}::onDemandLiveVerifyMode`;
    const prev = getStateKey(stateKey, { dataDir, now });
    const prevMode = typeof prev?.mode === 'string' ? prev.mode : '';

    if (mode !== 'default') {
      if (prevMode !== mode) {
        const overrideText = formatLiveVerificationOverrideText(settings);
        if (overrideText) {
          markStateKey(stateKey, { mode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevMode && prevMode !== 'default') {
      // 会话中途由关闭/仅引导重新恢复默认开启态时，补发 1 行恢复声明
      markStateKey(stateKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】实机流程验证: 已恢复开启（含 Stop 兜底门禁；按常驻规则第 7 节执行，单次跳过 #skip-verify）。'
        }
      });
    }
  }

  // 通道 C：日常代码审查护卫非默认开关覆写声明（仅顶层主会话；默认双出口开启态零注入、零写盘）
  if (!isChild) {
    const drMode = getDailyReviewMode(settings);
    const drKey = `${conversationId}::onDemandDailyReviewMode`;
    const prevDr = getStateKey(drKey, { dataDir, now });
    const prevDrMode = typeof prevDr?.mode === 'string' ? prevDr.mode : '';

    if (drMode !== 'default') {
      if (prevDrMode !== drMode) {
        const overrideText = formatDailyReviewOverrideText(settings);
        if (overrideText) {
          markStateKey(drKey, { mode: drMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevDrMode && prevDrMode !== 'default') {
      markStateKey(drKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】日常代码审查护卫: 已恢复开启（含 git commit 与 Stop 双出口审查门禁，单次跳过 #skip-review）。'
        }
      });
    }
  }

  // 通道 D：前端交互工艺（UI Craft）非默认开关覆写声明 + 零感知双信号自动唤醒（仅顶层主会话；覆写声明对齐通道 B/C，自动唤醒受低配额豁免）
  if (!isChild) {
    const ucMode = getUiCraftMode(settings);
    const ucModeKey = `${conversationId}::onDemandUiCraftMode`;
    const prevUcModeRec = getStateKey(ucModeKey, { dataDir, now });
    const prevUcMode = typeof prevUcModeRec?.mode === 'string' ? prevUcModeRec.mode : '';

    if (ucMode !== 'default') {
      if (prevUcMode !== ucMode) {
        const overrideText = formatUiCraftOverrideText(settings);
        if (overrideText) {
          markStateKey(ucModeKey, { mode: ucMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevUcMode && prevUcMode !== 'default') {
      markStateKey(ucModeKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】前端交互工艺护卫（UI Craft）: 已恢复开启（含 PreInvocation 自动唤醒与前端静态扫描并轨，单次跳过 #skip-ui-craft）。'
        }
      });
    }

    const uc = qg?.uiCraft;
    if (
      uc?.enabled !== false &&
      uc?.autoInjectEnabled !== false &&
      !hasEscapeHatch(lastUserInput, '#skip-ui-craft')
    ) {
      const uiKey = `${conversationId}::onDemandUiCraft`;
      const prevUi = getStateKey(uiKey, { dataDir, now });
      const invNum = Number(payload?.invocationNum);
      const triggeredByCommand = hasUiCraftSlashCommand(lastUserInput);
      const triggeredByIntent = invNum === 0 && hasFrontendUiIntent(lastUserInput);

      let shouldInjectUi = false;
      let compacted = false;
      let signal = '';
      let matchedPaths = [];
      let compactionCount = 0;

      if (!prevUi) {
        if (triggeredByCommand) {
          shouldInjectUi = true;
          signal = 'command';
        } else if (triggeredByIntent) {
          shouldInjectUi = true;
          signal = 'intent';
        } else if (Number.isFinite(invNum) && invNum >= 1) {
          const trail = detectTurnFileTrailFromEntries(getTurnEntries(), isFrontendUiPath);
          // 信号 B 收紧：仅存在前端写操作时唤醒，纯只读（read_file/view_file/read_files/fast_read_files）零唤醒
          if (trail.matched.length > 0 && trail.hasWrite) {
            matchedPaths = trail.matched;
            shouldInjectUi = true;
            signal = 'file_trail';
          }
        }
      } else if (!isLowQuotaUiExempt()) {
        compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        if (compactionCount > Number(prevUi?.compactionCount || 0)) {
          const trail = Number.isFinite(invNum) && invNum >= 1
            ? detectTurnFileTrailFromEntries(getTurnEntries(), isFrontendUiPath)
            : { matched: [], hasWrite: false };
          const allowFileTrail = trail.matched.length > 0 && trail.hasWrite;
          matchedPaths = allowFileTrail ? trail.matched : [];
          const hasExplicitSignal = triggeredByCommand || triggeredByIntent || allowFileTrail;
          const startedByCommand = prevUi?.signal === 'command';
          if (hasExplicitSignal || startedByCommand) {
            shouldInjectUi = true;
            compacted = true;
            signal = triggeredByCommand
              ? 'command'
              : (triggeredByIntent ? 'intent' : (allowFileTrail ? 'file_trail' : 'compaction'));
          }
        }
      }

      if (shouldInjectUi && !isLowQuotaUiExempt()) {
        if (!prevUi) {
          compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        }
        const workspaceRoots = collectWorkspaceRoots(payload);
        const preset = signal !== 'compaction' || !prevUi?.preset
          ? detectUiCraftPreset({ workspaceRoots, lastUserInput, matchedUiPaths: matchedPaths })
          : String(prevUi.preset);
        const designSystemPath = findProjectDesignSystemPath(workspaceRoots);
        const skillPath = resolveUiCraftSkillPath();
        markStateKey(uiKey, { preset, signal, compactionCount, injectedAt: now }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: buildUiCraftInjectText({
              skillPath,
              preset,
              designSystemPath,
              signal,
              compacted
            })
          }
        });
        emitInjectSignal('ui_craft', signal);
      }
    }
  }

  // 通道 E：Sculta 3D 无头建模非默认开关覆写声明 + 零感知双信号自动唤醒（仅顶层主会话；非 3D 会话零注入零写盘）
  if (!isChild) {
    const s3dMode = getSculta3dMode(settings);
    const s3dModeKey = `${conversationId}::onDemandSculta3dMode`;
    const prevS3dModeRec = getStateKey(s3dModeKey, { dataDir, now });
    const prevS3dMode = typeof prevS3dModeRec?.mode === 'string' ? prevS3dModeRec.mode : '';

    if (s3dMode !== 'default') {
      if (prevS3dMode !== s3dMode) {
        const overrideText = formatSculta3dOverrideText(settings);
        if (overrideText) {
          markStateKey(s3dModeKey, { mode: s3dMode }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: overrideText
            }
          });
        }
      }
    } else if (prevS3dMode && prevS3dMode !== 'default') {
      markStateKey(s3dModeKey, { mode: 'default' }, { dataDir, now });
      injectSteps.push({
        systemMessage: {
          systemMessage: '【天工实时覆写】Sculta 3D 建模自触发: 已恢复开启（检测到 3D 硬表面建模意图或 .sculta 文件时自动唤醒，单次跳过 #skip-3d）。'
        }
      });
    }

    const s3d = qg?.sculta3d;
    if (
      s3d?.enabled !== false &&
      s3d?.autoInjectEnabled !== false &&
      !hasEscapeHatch(lastUserInput, '#skip-3d')
    ) {
      const s3dKey = `${conversationId}::onDemandSculta3d`;
      const prevS3d = getStateKey(s3dKey, { dataDir, now });
      const invNum = Number(payload?.invocationNum);
      const triggeredByCommand = hasSculta3dSlashCommand(lastUserInput);
      const triggeredByIntent = invNum === 0 && hasSculta3dIntent(lastUserInput);

      let shouldInject3d = false;
      let compacted = false;
      let signal = '';
      let compactionCount = 0;

      if (!prevS3d) {
        if (triggeredByCommand) {
          shouldInject3d = true;
          signal = 'command';
        } else if (triggeredByIntent) {
          shouldInject3d = true;
          signal = 'intent';
        } else if (Number.isFinite(invNum) && invNum >= 1) {
          const trail = detectTurnFileTrailFromEntries(getTurnEntries(), isSculta3dPath);
          const allowFileTrail = trail.matched.length > 0 &&
            (trail.hasWrite || !isReadOnlyDiscussionOrQuestion(lastUserInput));
          if (allowFileTrail) {
            shouldInject3d = true;
            signal = 'file_trail';
          }
        }
      } else if (!isLowQuotaUiExempt()) {
        compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        if (compactionCount > Number(prevS3d?.compactionCount || 0)) {
          const trail = Number.isFinite(invNum) && invNum >= 1
            ? detectTurnFileTrailFromEntries(getTurnEntries(), isSculta3dPath)
            : { matched: [], hasWrite: false };
          const allowFileTrail = trail.matched.length > 0 &&
            (trail.hasWrite || !isReadOnlyDiscussionOrQuestion(lastUserInput));
          const hasExplicitSignal = triggeredByCommand || triggeredByIntent || allowFileTrail;
          const strippedForCompaction = stripCodeBlocksAndInlineCode(lastUserInput).trim();
          const isPureNon3dTurn = isReadOnlyDiscussionOrQuestion(lastUserInput) ||
            (SCULTA_BACKEND_EXCLUDE_RE.test(strippedForCompaction) && !SCULTA_3D_CONTEXT_RE.test(lastUserInput));
          if (hasExplicitSignal || !isPureNon3dTurn) {
            shouldInject3d = true;
            compacted = true;
            signal = triggeredByCommand
              ? 'command'
              : (triggeredByIntent ? 'intent' : (allowFileTrail ? 'file_trail' : 'compaction'));
          }
        }
      }

      if (shouldInject3d && !isLowQuotaUiExempt()) {
        if (!prevS3d) {
          compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        }
        const skillPath = resolveSculta3dSkillPath();
        markStateKey(s3dKey, { signal, compactionCount, injectedAt: now }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: buildSculta3dInjectText({
              skillPath,
              signal,
              compacted
            })
          }
        });
        emitInjectSignal('sculta_3d', signal);
      }
    }

    // 通道 G：本地原生桌面 GUI（cua-driver）按需感知提示（仅首轮明确操控原生桌面软件意图触发，0 常驻开销）
    const desktopCfg = qg?.desktopGui;
    if (
      desktopCfg?.enabled !== false &&
      Number(payload?.invocationNum) === 0 &&
      hasDesktopGuiIntent(lastUserInput)
    ) {
      const dgKey = `${conversationId}::onDemandDesktopGui`;
      const prevDg = getStateKey(dgKey, { dataDir, now });
      const driverState = probeDesktopDriverFast({
        dataDir,
        env: ctx.env,
        homeDir: ctx.homeDir,
        existsSyncImpl: ctx.existsSyncImpl,
        now
      });
      const stateTag = driverState.installed ? 'ready' : 'missing';
      if (!prevDg || prevDg.stateTag !== stateTag) {
        markStateKey(dgKey, { stateTag, injectedAt: now }, { dataDir, now });
        const dgMessage = driverState.installed
          ? [
              '【天工本地桌面 GUI 路由提示】已检测到本机 `cua-driver` 就绪。',
              '- 原生桌面软件/游戏/图形编辑器 GUI 操控请委派 `invoke_subagent(TypeName="desktop", Model="flash")`（网页与 localhost 页面继续走官方 `browser`）；',
              '- 默认后台 UIA 优先，DirectX/游戏/自绘窗口如需前台可见请先征得用户授权；任务结束后保留 `desktop` 为 `Idle` 以便 `send_message` 续操同一窗口。'
            ].join('\n')
          : buildDesktopDriverInstallHint({
              platform: driverState.platform,
              reason: '【天工本地桌面 GUI 能力提示】检测到原生桌面软件 GUI 操控请求，但本机尚未安装 MIT 独立组件 `cua-driver`（天工不自动安装第三方二进制）：'
            });
        injectSteps.push({
          systemMessage: {
            systemMessage: dgMessage
          }
        });
      }
    }
  }

  // 通道 F：CodeGraph 索引自动感知与精确 projectPath 锚点（覆盖顶层主会话 + 非系统/非浏览器/非批量工作流子代理；无 .codegraph/ 零注入零写盘）
  let detectedCodegraph = null;
  const eligibleForCodegraph =
    !isMonitor &&
    !isNarrator &&
    !hierarchy?.self?.isWorkflowAgent &&
    !CODEGRAPH_EXCLUDED_SUBAGENTS.has(selfAgentLower) &&
    !hasEscapeHatch(lastUserInput, '#skip-codegraph');
  if (eligibleForCodegraph) {
    const wsCandidates = [
      ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
      payload?.workspaceRoot,
      payload?.cwd
    ].filter((p) => typeof p === 'string' && p.trim());
    detectedCodegraph = detectCodegraphWorkspace(wsCandidates);
    if (detectedCodegraph?.found) {
      const cgKey = `${conversationId}::onDemandCodegraph`;
      const prevCg = getStateKey(cgKey, { dataDir, now });
      const compactionCount = prevCg
        ? countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now })
        : 0;
      const shouldInjectCg =
        !prevCg ||
        prevCg.projectPath !== detectedCodegraph.projectPath ||
        compactionCount > Number(prevCg.compactionCount || 0);
      if (shouldInjectCg) {
        const compacted = Boolean(prevCg && compactionCount > Number(prevCg.compactionCount || 0));
        const finalCompactionCount = prevCg
          ? compactionCount
          : countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
        const isSwarmWorker = Boolean(isChild && selfKind === 'swarm_worker');
        const msg = formatCodegraphInjectMessage(detectedCodegraph.projectPath, { isSwarmWorker, compacted });
        if (msg) {
          markStateKey(cgKey, {
            projectPath: detectedCodegraph.projectPath,
            compactionCount: finalCompactionCount,
            injectedAt: now
          }, { dataDir, now });
          injectSteps.push({
            systemMessage: {
              systemMessage: msg
            }
          });
          emitInjectSignal('codegraph', compacted ? 'compaction' : (isSwarmWorker ? 'swarm_worker' : 'workspace_index'));
        }
      }
    }
  }

  // 通道 G：顶层主会话调研隔离防膨胀轻提醒（零 PostToolUse 开销，按本轮探索强度去重提醒 1 次，纯建议不拦截）
  const invNumForG = Number(payload?.invocationNum);
  const plainUserTextForG = extractUserRequestPlainText(lastUserInput);
  if (
    !isChild &&
    !treeHasActiveSwarm &&
    Number.isFinite(invNumForG) &&
    invNumForG >= 1 &&
    !hasEscapeHatch(lastUserInput, '#skip-research-remind') &&
    !RESEARCH_NO_DELEGATION_RE.test(plainUserTextForG) &&
    !isLowQuotaUiExempt()
  ) {
    const turnCtx = getTurnContext();
    const exploreStats = analyzeTurnResearchExploration(turnCtx.entries);
    const overExploreThreshold =
      exploreStats.exploreCallCount >= RESEARCH_EXPLORE_CALL_THRESHOLD ||
      exploreStats.uniqueFileCount >= RESEARCH_UNIQUE_FILE_THRESHOLD;
    if (!exploreStats.hasResearchSubagent && overExploreThreshold) {
      const riKey = `${conversationId}::onDemandResearchIsolation`;
      const prevRi = getStateKey(riKey, { dataDir, now });
      const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
      const turnAnchor = turnCtx.turnAnchor || `inv:${invNumForG}`;
      const alreadyRemindedThisTurn = Boolean(
        prevRi &&
        prevRi.turnAnchor === turnAnchor &&
        compactionCount <= Number(prevRi.compactionCount || 0)
      );
      if (!alreadyRemindedThisTurn) {
        const targetResearchModel = qg?.modelRouting?.gateway ? qg.modelRouting.researchSubagentModel : formatHostSubagentModelArg(qg?.modelRouting?.researchSubagentModel, { dataDir }) || 'Gemini Helium (High)';
        const cgHint = detectedCodegraph?.found && !exploreStats.hasCodegraphCall
          ? `；本工作区已有 .codegraph/，跨文件调用链也可先调 codegraph_explore(projectPath="${detectedCodegraph.projectPath}")`
          : '';
        const remindText = [
          `【天工调研隔离提醒】主会话本轮已连续只读探索 ${exploreStats.exploreCallCount} 次（涉及 ${exploreStats.uniqueFileCount} 个不同文件），尚未派发调研子代理。`,
          `- 若仍需跨链路摸底、影响面扫描或查库/日志，建议派 \`invoke_subagent(TypeName="research", Model="flash")\`（自动接管为 ${targetResearchModel}）隔离消化大上下文并仅回 \`file:line\` 摘要${cgHint}（单次跳过 #skip-research-remind）。`
        ].join('\n');
        markStateKey(riKey, {
          turnAnchor,
          compactionCount,
          exploreCallCount: exploreStats.exploreCallCount,
          uniqueFileCount: exploreStats.uniqueFileCount,
          remindedAt: now
        }, { dataDir, now });
        injectSteps.push({
          systemMessage: {
            systemMessage: remindText
          }
        });
        emitInjectSignal('research_isolation', 'high_read_trail');
      }
    }
  }

  // 通道 H：轻量任务看板压缩后自动重注（正常轮次零开销；仅顶层主会话触发原生上下文压缩后自动恢复 .tiangong/task-board.md）
  if (!isChild && !hasEscapeHatch(lastUserInput, '#skip-plan')) {
    const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
    if (compactionCount > 0) {
      const tbKey = `${conversationId}::onDemandTaskBoard`;
      const prevTb = getStateKey(tbKey, { dataDir, now });
      if (!prevTb || compactionCount > Number(prevTb.compactionCount || 0)) {
        const wsHint = resolveWorkspaceHintFromPayload(payload);
        const board = wsHint ? readWorkspaceTaskBoard(wsHint, { includeExecutionFallback: true }) : null;
        if (board) {
          const msg = formatTaskBoardCompactionMessage(board, compactionCount);
          if (msg) {
            markStateKey(tbKey, {
              compactionCount,
              contentHash: board.contentHash,
              relPath: board.relPath,
              injectedAt: now
            }, { dataDir, now });
            injectSteps.push({
              systemMessage: {
                systemMessage: msg
              }
            });
            appendEvent({
              ts: now,
              event: 'PreInvocation',
              rule: 'task_board_compaction_inject',
              action: 'inject',
              conversationId,
              target: `${board.relPath} (compaction #${compactionCount})`,
              reason: `第 ${compactionCount} 次原生压缩后已自动重注任务看板锚点`
            }, { dataDir });
            emitInjectSignal('task_board', 'compaction');
          }
        }
      }
    }
  }

  // 通道 I：个人规则托管整理 & 统一知识资产治理（/kb audit | init | sync）按需唤醒（零常驻前缀开销）
  const evaluateUserTurnOnce = (stateKey, compactionCount) => {
    const turnCtx = getTurnContext();
    const ctxAnchor = turnCtx.turnAnchor || '';
    const inputHash = createHash('sha256').update(lastUserInput).digest('hex').slice(0, 12);
    const turnAnchor = ctxAnchor ? `${ctxAnchor}:${inputHash}` : `input:${inputHash}`;
    const prev = getStateKey(stateKey, { dataDir, now });
    const stepNow = Number(payload?.initialNumSteps || 0);
    const sameCompaction = Boolean(prev && Number(prev.compactionCount || 0) === compactionCount);
    if (sameCompaction && prev.turnAnchor === turnAnchor) {
      return { shouldInject: false, record: null };
    }
    // 首步时 transcript 若尚未写入 USER_INPUT，后续步补齐稳定锚点且仍属同一轮发言时就地升级状态、不再重复注入
    const isLateTranscriptSameTurn = Boolean(
      sameCompaction &&
      !prev.ctxAnchor &&
      ctxAnchor &&
      prev.inputHash === inputHash &&
      (turnCtx.userStepIndex < 0 || turnCtx.userStepIndex <= Number(prev.initialNumSteps || 0))
    );
    const record = {
      turnAnchor,
      ctxAnchor,
      inputHash,
      initialNumSteps: stepNow,
      compactionCount,
      injectedAt: now
    };
    if (isLateTranscriptSameTurn) {
      if (!ctx.dryRun) markStateKey(stateKey, record, { dataDir, now });
      return { shouldInject: false, record: null };
    }
    return { shouldInject: true, record };
  };
  const kbIntent = (!isChild && !hasEscapeHatch(lastUserInput, '#skip-kb')) ? detectKbIntent(lastUserInput) : null;
  const isTidyIntent = (!isChild && !hasEscapeHatch(lastUserInput, '#skip-personal-audit'))
    ? detectPersonalRulesTidyIntent(lastUserInput)
    : false;
  const kbMentionsMemoryOrProject = /(?:记忆|外部导入|项目文档|项目地图|索引)/.test(extractUserRequestPlainText(lastUserInput));
  if (kbIntent && (kbIntent.explicit || !isTidyIntent || kbMentionsMemoryOrProject)) {
    const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
    const kbKey = `${conversationId}::onDemandKb:${kbIntent.mode}`;
    const turnCheck = evaluateUserTurnOnce(kbKey, compactionCount);
    if (turnCheck.shouldInject) {
      const wsHint = resolveWorkspaceHintFromPayload(payload, ctx);
      const protocolText = buildKbAwakeningProtocolText(kbIntent.mode, wsHint);
      if (!ctx.dryRun) {
        markStateKey(kbKey, turnCheck.record, { dataDir, now });
        emitInjectSignal('kb_ops', kbIntent.explicit ? `slash_${kbIntent.mode}` : `intent_${kbIntent.mode}`);
      }
      injectSteps.push({
        systemMessage: { systemMessage: protocolText }
      });
    }
  } else if (!isChild && !hasEscapeHatch(lastUserInput, '#skip-personal-audit')) {
    const tiangongHomeOpt = ctx.tiangongHome || ctx.home;
    const auditOpts = {
      dataDir,
      host: ctx.host || 'antigravity',
      ...(tiangongHomeOpt ? { tiangongHome: tiangongHomeOpt } : {}),
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      ...(ctx.agConfigRoot ? { agConfigRoot: ctx.agConfigRoot } : {}),
      ...(ctx.claudeConfigDir ? { claudeConfigDir: ctx.claudeConfigDir } : {}),
      ...(ctx.codexConfigDir ? { codexConfigDir: ctx.codexConfigDir } : {}),
      ...(ctx.dryRun ? { noCache: true, noWrite: true } : {})
    };
    if (isTidyIntent) {
      const compactionCount = countTranscriptCompactions(conversationId, { appDataDir: ctx.appDataDir, dataDir, now });
      const tidyKey = `${conversationId}::onDemandPersonalRulesTidy`;
      const turnCheck = evaluateUserTurnOnce(tidyKey, compactionCount);
      if (turnCheck.shouldInject) {
        const report = auditPersonalRules(auditOpts);
        const protocolText = buildPersonalRulesTidyProtocolText(report);
        if (!ctx.dryRun) {
          markStateKey(tidyKey, turnCheck.record, { dataDir, now });
          emitInjectSignal('personal_rules_tidy', 'user_intent');
        }
        injectSteps.push({
          systemMessage: { systemMessage: protocolText }
        });
      }
    } else if (Number(payload?.invocationNum) === 0) {
      const pdCfg = readPersonalDocsConfigForDelivery({
        dataDir,
        ...(tiangongHomeOpt ? { tiangongHome: tiangongHomeOpt } : {}),
        homeDir: ctx.homeDir
      });
      const dismissedAt = Number(pdCfg.auditReminderDismissedAt || 0);
      const globalHintKey = '__global__::personalRulesAuditHint';
      const prevHint = getStateKey(globalHintKey, { dataDir, now });
      const inCooldown = prevHint && (now - Number(prevHint.remindedAt || 0)) < PERSONAL_RULES_AUDIT_HINT_COOLDOWN_MS;
      const inDismiss = dismissedAt > 0 && (now - dismissedAt) < PERSONAL_RULES_AUDIT_DISMISS_MS;
      if (!inCooldown && !inDismiss && !pdCfg.unreadable) {
        const report = auditPersonalRules(auditOpts);
        if (report.shouldSuggestTidy) {
          const kb = (report.summary.totalExpandedBytes / 1024).toFixed(1);
          const reasons = [];
          if (report.summary.totalExpandedBytes >= report.thresholds.highWarnBytes) reasons.push(`常驻展开 ${kb} KB`);
          if (report.summary.crossHostIssueCount > 0) reasons.push(`含 ${report.summary.crossHostIssueCount} 处跨宿主无效条款`);
          if (report.summary.unindexedLargeDocCount > 0) reasons.push(`${report.summary.unindexedLargeDocCount} 份超长参考文档未建节级索引`);
          const hintLine = `【天工个人规则健康提示】检测到全局常驻规则存在膨胀/冗余（${reasons.join('，')}）；随时可对天工说「帮我整理瘦身个人规则」获取只读体检与拆分预览（7 天内不重复提示，单次跳过 #skip-personal-audit）。`;
          if (!ctx.dryRun) {
            markStateKey(globalHintKey, { remindedAt: now, status: report.status, bytes: report.summary.totalExpandedBytes }, { dataDir, now });
            emitInjectSignal('personal_rules_tidy', 'bloat_hint');
          }
          injectSteps.push({
            systemMessage: { systemMessage: hintLine }
          });
        }
      }
    }
  }

  if (!injectSteps.length) return null;
  const prepare = ctx.prepareInjection || ((step) => redactCredentialsDeep(step).value);
  return { injectSteps: injectSteps.map(prepare) };
}
