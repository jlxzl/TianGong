/**
 * 天工（TianGong）本地桌面 GUI（cua-driver MCP）事中安全围栏（PreToolUse）
 *
 * 职责与边界：
 * 1. 仅作用于 cua-driver / tiangong-desktop-driver 的 MCP 调用（兼容 call_mcp_tool 与直连 mcp_*）。
 * 2. 五类确定性拦截，防止 desktop 子代理突破权限沙箱或误伤高危桌面状态：
 *    - 跨界浏览器工具拦截（desktop_fence_browser，默认 deny）：禁止经 cua-driver 操作浏览器，网页任务须走内置 browser 子代理
 *    - 终端窗口防沙箱逃逸（desktop_fence_terminal，默认 deny）：禁止向 PowerShell/cmd/Terminal 等外壳窗口输入键鼠绕过无 run_command 限制
 *    - 敏感安全/凭据/系统管理窗口拦截（desktop_fence_sensitive_app，凭据/系统工具默认 deny，支付/网银默认 force_ask）
 *    - 高危快捷键拦截（desktop_fence_hotkey：Win+R 默认 deny 防逃逸；Shift+Delete/Ctrl+Alt+Del/Alt+F4/Win+L 默认 force_ask）
 *    - 未授权前台抢焦/全屏桌面接管（desktop_fence_foreground，默认 force_ask，显式授权前台可见后放行）
 * 3. 支持 #allow-danger 单次逃生口、maxForceAskPerTurn 同轮限频降级、events.jsonl 审计记录与全链路 Fail-Open。
 */

import { appendEvent } from '../../core/events.mjs';
import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { updateStateKey } from '../../core/state.mjs';
import { extractUserRequestPlainText, hasEscapeHatch } from './escape-hatch.mjs';

const CUA_SERVER_RE = /(?:^|[_-])(?:cua[-_]driver|tiangong[-_]desktop[-_]driver)(?:$|[_-])/i;
const DIRECT_CUA_TOOL_RE = /^mcp_.*(?:cua[-_]driver|tiangong[-_]desktop[-_]driver)[_-]+(.+)$/i;
const BROWSER_TOOL_RE = /^(?:browser(?:$|[_.-])|get_browser_state$)/i;

// 过滤掉普通源码/文档文件名后缀后再匹配终端程序名，避免编辑器标题含 foo_cmd.md / notes-wt.txt 误报
const DOC_OR_CODE_FILE_RE = /\b[A-Za-z0-9_.-]+\.(?:md|mdx|txt|ts|tsx|js|jsx|mjs|cjs|json|yml|yaml|cs|py|rs|go|java|html|css|scss|sql|log|xml|ini|toml)\b/gi;
const TERMINAL_WINDOW_RE = /(?:^|[\s\\/:])(?:pwsh(?:\.exe)?|powershell(?:\.exe)?|windows\s+powershell|cmd\.exe|command\s+prompt|命令提示符|windows\s+terminal|wt\.exe|conhost(?:\.exe)?|git\s+bash|mintty(?:\.exe)?|wsl(?:\.exe)?|terminal\.app|iterm2?|alacritty|wezterm|kitty|gnome-terminal|konsole|xterm|tmux)(?:$|[\s\\/:,()\[\]-])|^\s*(?:cmd|wt)\s*$/i;

const HARD_SENSITIVE_APP_RE = /(?:\b1password\b|\bbitwarden\b|\bkeepass(?:xc)?\b|\blastpass\b|\bdashlane\b|\benpass\b|\bvaultwarden\b|\bcredential\s+manager\b|凭据管理器|\bwindows\s+security\b|\bwindows\s+defender\b|\bregedit(?:\.exe)?\b|注册表编辑器|\bdiskmgmt(?:\.msc)?\b|磁盘管理|\bgpedit(?:\.msc)?\b|本地组策略|\bsecpol(?:\.msc)?\b|本地安全策略|\bcompmgmt(?:\.msc)?\b|计算机管理|\bservices\.msc\b|用户账户控制|\buser\s+account\s+control\b|\buac\b)/i;

const SOFT_SENSITIVE_APP_RE = /(?:网上银行|网银|手机银行|支付宝|微信支付|云闪付|收银台|付款确认|\bmetamask\b|\bphantom\s+wallet\b|\brabby\s+wallet\b|\bbinance\b|\bcoinbase\b|\bokx\b|\bbybit\b|\bkraken\b|\bstripe\s+dashboard\b|\bpaypal\b|\btaskmgr(?:\.exe)?\b|任务管理器)/i;

const FOREGROUND_USER_AUTH_RE = /(?:前台|可见|置顶|焦点|抢焦|全屏|游戏画面|游戏窗口|允许切前台|允许前台|直接操作屏幕|\b(?:foreground|bring\s+to\s+front|visible\s+control|directx|opengl|vulkan|fullscreen)\b|#allow-foreground)/i;
const FOREGROUND_USER_NEGATION_RE = /(?:(?:不要|别|勿|禁止|严禁|不允许|不能|切勿|无需|不用|避免|不得)\s*[^\r\n，。！？,.;:]{0,12}(?:前台|可见|置顶|焦点|抢焦|全屏|切前台)|(?:\b(?:do\s+not|don't|never|no|avoid|forbid)\b)[^\r\n,.!?;:]{0,20}\b(?:foreground|fullscreen|focus|bring\s+to\s+front|visible\s+control)\b)/i;

const WRITE_ACTION_TOOLS = new Set([
  'click', 'double_click', 'right_click', 'triple_click', 'middle_click',
  'mouse_down', 'mouse_up', 'drag', 'move', 'scroll',
  'type_text', 'type', 'key', 'press_key', 'hotkey', 'key_down', 'key_up', 'paste', 'set_value',
  'invoke_menu', 'run_steps', 'launch', 'launch_app', 'bring_to_front', 'focus', 'focus_window',
  'close', 'close_window'
]);

const WRITE_ARG_KEYS = [
  'click', 'double_click', 'right_click', 'triple_click', 'middle_click',
  'mouse_down', 'mouse_up', 'drag', 'move', 'scroll',
  'type_text', 'type', 'text', 'key', 'keys', 'press_key', 'hotkey', 'shortcut', 'combo', 'chord',
  'key_down', 'key_up', 'paste', 'set_value', 'value', 'invoke_menu', 'menu_path',
  'launch', 'launch_path', 'close'
];

const MODIFIER_TOKENS = new Set(['ctrl', 'alt', 'shift', 'meta']);

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function summarizeTarget(raw, maxLen = 80) {
  const clean = redactCredentialText(String(raw || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return 'desktop-gui';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

/**
 * 识别当前工具调用是否指向 cua-driver MCP 服务
 */
export function resolveCuaDriverMcpCall(toolName, args) {
  const name = String(toolName || '').trim();
  const lower = name.toLowerCase();
  if (lower === 'call_mcp_tool') {
    const serverName = String(args?.ServerName ?? args?.serverName ?? args?.server ?? '').trim();
    const mcpTool = String(args?.ToolName ?? args?.toolName ?? args?.tool ?? '').trim();
    const rawArgs = args?.Arguments ?? args?.arguments ?? args?.args ?? {};
    if (!CUA_SERVER_RE.test(serverName)) return null;
    let parsedArgs = {};
    if (isPlainObject(rawArgs)) {
      parsedArgs = rawArgs;
    } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        const obj = JSON.parse(rawArgs);
        if (isPlainObject(obj)) parsedArgs = obj;
      } catch {
        parsedArgs = { _raw: rawArgs };
      }
    }
    return { serverName, mcpTool: mcpTool.toLowerCase(), mcpArgs: parsedArgs };
  }

  const direct = DIRECT_CUA_TOOL_RE.exec(name);
  if (direct) {
    return {
      serverName: 'cua-driver',
      mcpTool: String(direct[1] || '').trim().toLowerCase(),
      mcpArgs: isPlainObject(args) ? args : {}
    };
  }
  return null;
}

function unwrapArrayField(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return [];
    }
  }
  return [];
}

function collectActionNodes(mcpTool, mcpArgs, out = [], depth = 0) {
  if (depth > 4 || !isPlainObject(mcpArgs)) return out;
  const topAction = String(mcpArgs.action ?? mcpArgs.type ?? mcpArgs.kind ?? '').trim().toLowerCase();
  out.push({ tool: topAction || mcpTool, outerTool: mcpTool, args: mcpArgs });

  for (const act of unwrapArrayField(mcpArgs.actions)) {
    if (!isPlainObject(act)) continue;
    const subTool = String(act.action ?? act.type ?? act.tool ?? act.kind ?? '').trim().toLowerCase();
    const subArgs = isPlainObject(act.args) ? { ...act, ...act.args } : act;
    collectActionNodes(subTool || mcpTool, subArgs, out, depth + 1);
  }
  for (const step of unwrapArrayField(mcpArgs.steps)) {
    if (!isPlainObject(step)) continue;
    const subTool = String(step.tool ?? step.action ?? step.type ?? step.kind ?? '').trim().toLowerCase();
    const subArgs = isPlainObject(step.args) ? { ...step, ...step.args } : step;
    collectActionNodes(subTool || mcpTool, subArgs, out, depth + 1);
  }
  return out;
}

function collectTargetStrings(obj, out = [], depth = 0) {
  if (depth > 5 || !obj) return out;
  if (typeof obj === 'string') {
    const s = obj.trim();
    if (s) out.push(s);
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectTargetStrings(item, out, depth + 1);
    return out;
  }
  if (isPlainObject(obj)) {
    const targetKeys = [
      'app', 'app_name', 'application', 'launch', 'launch_path', 'path', 'exe', 'process',
      'process_name', 'bundle_id', 'aumid', 'window', 'window_title', 'title', 'name', 'target'
    ];
    for (const key of targetKeys) {
      if (key in obj) collectTargetStrings(obj[key], out, depth + 1);
    }
    for (const child of [...unwrapArrayField(obj.actions), ...unwrapArrayField(obj.steps)]) {
      collectTargetStrings(child, out, depth + 1);
    }
  }
  return out;
}

function normalizeKeyTokens(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizeKeyTokens(item));
  }
  if (typeof raw !== 'string') return [];
  return raw
    .toLowerCase()
    .split(/[\s+\-,]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => {
      if (t === 'control' || t === 'lctrl' || t === 'rctrl') return 'ctrl';
      if (t === 'option' || t === 'lalt' || t === 'ralt') return 'alt';
      if (t === 'lshift' || t === 'rshift') return 'shift';
      if (t === 'command' || t === 'cmd' || t === 'win' || t === 'windows' || t === 'super' || t === 'gui' || t === 'lwin' || t === 'rwin' || t === 'meta') return 'meta';
      if (t === 'del') return 'delete';
      return t;
    });
}

function extractBoolModifiers(a) {
  const mods = [];
  if (!isPlainObject(a)) return mods;
  if (a.ctrl === true || a.control === true) mods.push('ctrl');
  if (a.alt === true || a.option === true) mods.push('alt');
  if (a.shift === true) mods.push('shift');
  if (a.win === true || a.windows === true || a.meta === true || a.cmd === true || a.command === true || a.super === true || a.gui === true) {
    mods.push('meta');
  }
  return mods;
}

function collectHotkeyCombos(nodes) {
  const combos = [];
  const heldModifiers = new Set();

  for (const node of nodes) {
    const a = node.args || {};
    const tool = String(node.tool || '').toLowerCase();
    const explicitMods = [
      ...normalizeKeyTokens(a.modifiers ?? a.mods ?? []),
      ...extractBoolModifiers(a)
    ];
    const keySources = [a.key, a.keys, a.hotkey, a.shortcut, a.combo, a.chord];
    const nodeKeys = [];
    for (const src of keySources) {
      if (src == null) continue;
      nodeKeys.push(...normalizeKeyTokens(src));
    }

    if (tool === 'key_up') {
      for (const tok of [...explicitMods, ...nodeKeys]) heldModifiers.delete(tok);
      continue;
    }

    if (tool === 'key_down') {
      for (const tok of [...explicitMods, ...nodeKeys]) {
        if (MODIFIER_TOKENS.has(tok)) heldModifiers.add(tok);
      }
      const mergedDown = [...new Set([...heldModifiers, ...explicitMods, ...nodeKeys])];
      if (mergedDown.length > 0) combos.push(mergedDown);
      continue;
    }

    for (const src of keySources) {
      if (src == null) continue;
      const tokens = [...new Set([...heldModifiers, ...explicitMods, ...normalizeKeyTokens(src)])];
      if (tokens.length > 0) combos.push(tokens);
    }
  }
  return combos;
}

function hasWriteIntent(mcpTool, mcpArgs, nodes) {
  if (WRITE_ACTION_TOOLS.has(mcpTool)) return true;
  if (isPlainObject(mcpArgs)) {
    if (mcpArgs.focus === true || String(mcpArgs.delivery_mode || '').trim().toLowerCase() === 'foreground') return true;
    for (const k of WRITE_ARG_KEYS) {
      if (mcpArgs[k] !== undefined && mcpArgs[k] !== null && mcpArgs[k] !== false && mcpArgs[k] !== '') return true;
    }
    if (unwrapArrayField(mcpArgs.actions).length > 0 || unwrapArrayField(mcpArgs.steps).length > 0) return true;
  }
  return nodes.some((n) => {
    if (n.tool && WRITE_ACTION_TOOLS.has(n.tool)) return true;
    if (isPlainObject(n.args)) {
      if (n.args.focus === true || String(n.args.delivery_mode || '').trim().toLowerCase() === 'foreground') return true;
      for (const k of WRITE_ARG_KEYS) {
        if (n.args[k] !== undefined && n.args[k] !== null && n.args[k] !== false && n.args[k] !== '') return true;
      }
    }
    return false;
  });
}

function hasForegroundUserAuthorization(lastUserInput) {
  const directText = extractUserRequestPlainText(lastUserInput);
  if (!directText) return false;
  if (/(?:^|[\s(（【\[])#allow-foreground(?=$|[\s.,;:!?，。；：！？)）】\]])/i.test(directText)) return true;
  if (FOREGROUND_USER_NEGATION_RE.test(directText)) return false;
  return FOREGROUND_USER_AUTH_RE.test(directText);
}

function stripDocFilenames(text) {
  return String(text || '').replace(DOC_OR_CODE_FILE_RE, ' ');
}

function detectDangerousHotkey(combos) {
  for (const tokens of combos) {
    const set = new Set(tokens);
    // Win+R / Meta+R：可调出运行框绕过无 run_command 沙箱，直接硬拦截
    if (set.has('meta') && set.has('r')) {
      return {
        rule: 'desktop_fence_hotkey',
        decision: 'deny',
        label: 'Win+R',
        reason: '【天工桌面安全围栏】已拦截快捷键 Win+R（防止通过系统运行对话框绕过 desktop 子代理无终端权限的沙箱边界）。确需执行请由用户确认并附 #allow-danger。'
      };
    }
    if (set.has('ctrl') && set.has('alt') && set.has('delete')) {
      return {
        rule: 'desktop_fence_hotkey',
        decision: 'deny',
        label: 'Ctrl+Alt+Delete',
        reason: '【天工桌面安全围栏】已拦截系统级安全热键 Ctrl+Alt+Delete。'
      };
    }
    if (set.has('shift') && set.has('delete')) {
      return {
        rule: 'desktop_fence_hotkey',
        decision: 'force_ask',
        label: 'Shift+Delete',
        reason: '【天工桌面安全围栏】检测到永久删除快捷键 Shift+Delete（绕过回收站），请确认是否继续。'
      };
    }
    if (set.has('meta') && set.has('l')) {
      return {
        rule: 'desktop_fence_hotkey',
        decision: 'force_ask',
        label: 'Win+L',
        reason: '【天工桌面安全围栏】检测到系统锁屏快捷键 Win+L，请确认是否继续。'
      };
    }
    if (set.has('alt') && set.has('f4')) {
      return {
        rule: 'desktop_fence_hotkey',
        decision: 'force_ask',
        label: 'Alt+F4',
        reason: '【天工桌面安全围栏】检测到强制关闭窗口快捷键 Alt+F4（可能导致未保存内容丢失），请确认是否继续。'
      };
    }
  }
  return null;
}

function detectForegroundEscalation(mcpTool, mcpArgs, nodes) {
  if (mcpTool === 'bring_to_front' || mcpTool === 'focus_window') {
    return mcpTool;
  }
  if (mcpArgs?.focus === true) return 'focus:true';
  for (const node of nodes) {
    const a = node.args || {};
    if (String(a.delivery_mode || '').trim().toLowerCase() === 'foreground') {
      return 'delivery_mode:foreground';
    }
    if (isPlainObject(a.target) && String(a.target.kind || '').trim().toLowerCase() === 'desktop') {
      return 'target.kind:desktop';
    }
  }
  return '';
}

function applyForceAskBudget(decision, payload, ctx, baseReason) {
  if (decision !== 'force_ask') return { decision, reason: baseReason };
  const maxPerTurn = Number(ctx?.settings?.modules?.quotaGuard?.safetyFence?.maxForceAskPerTurn ?? 1);
  if (maxPerTurn <= 0) {
    return {
      decision: 'deny',
      reason: `${baseReason}\n（当前配置禁止弹出交互确认，已按安全策略直接拦截；确需放行请附 #allow-danger。）`
    };
  }
  const convId = String(payload?.conversationId || '').trim();
  const dataDir = ctx?.dataDir;
  if (!convId || !dataDir) return { decision, reason: baseReason };
  const turnKey = `${convId}::desktopFenceForceAsk`;
  const userTurnTag = String(payload?.lastUserInput || '').slice(0, 120);
  let overLimit = false;
  try {
    updateStateKey(turnKey, (prev) => {
      const sameTurn = prev && prev.userTurnTag === userTurnTag;
      const count = sameTurn ? Number(prev.count || 0) : 0;
      if (count >= maxPerTurn) {
        overLimit = true;
        return { userTurnTag, count: count + 1, updatedAt: ctx.now || Date.now() };
      }
      return { userTurnTag, count: count + 1, updatedAt: ctx.now || Date.now() };
    }, { dataDir });
  } catch {
    return { decision, reason: baseReason };
  }
  if (overLimit) {
    return {
      decision: 'deny',
      reason: `${baseReason}\n（本轮高危桌面交互确认已达上限 ${maxPerTurn} 次，自动降级为拒绝以防连环弹窗；确需继续请由用户明确确认并附 #allow-danger。）`
    };
  }
  return { decision, reason: baseReason };
}

/**
 * 评估 cua-driver MCP 工具调用的桌面安全围栏规则
 * @returns {{ decision: 'deny' | 'force_ask', reason: string } | null}
 */
export function evaluateDesktopSafetyFence(payload, toolName, args, ctx) {
  try {
    const qg = ctx?.settings?.modules?.quotaGuard;
    if (qg?.safetyFence?.enabled === false) return null;
    if (qg?.desktopGui?.safetyGuardEnabled === false) return null;

    const resolved = resolveCuaDriverMcpCall(toolName, args);
    if (!resolved) return null;

    const { mcpTool, mcpArgs } = resolved;
    const lastUserInput = String(payload?.lastUserInput || '');
    const allowDanger = hasEscapeHatch(lastUserInput, '#allow-danger');
    const dataDir = ctx?.dataDir;
    const now = ctx?.now || Date.now();
    const convId = payload?.conversationId;

    const nodes = collectActionNodes(mcpTool, mcpArgs);

    // 规则 1：严禁借 cua-driver 操控浏览器（覆盖顶层与嵌套 run_steps / actions），网页任务必须走官方 browser 子代理
    const browserNode = BROWSER_TOOL_RE.test(mcpTool)
      ? mcpTool
      : (nodes.find((n) => n.tool && BROWSER_TOOL_RE.test(n.tool))?.tool || '');
    if (browserNode) {
      const reason = '【天工路由与安全围栏】已拦截通过 cua-driver 调用浏览器工具：网页与 Web 应用任务必须交由 Antigravity 官方内置 browser 子代理，desktop 子代理仅用于本地原生桌面软件。';
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'desktop_fence_browser',
        action: 'deny',
        conversationId: convId,
        target: `${resolved.serverName}/${browserNode}`,
        reason: '拦截 cua-driver 跨界调用 browser 工具'
      }, { dataDir });
      return { decision: 'deny', reason };
    }

    if (allowDanger) return null;

    // 畸形未解析字符串参数兜底防绕过：直接扫原始串中的终端/凭据/Win+R 高危线索
    if (typeof mcpArgs._raw === 'string' && mcpArgs._raw.trim()) {
      const rawText = stripDocFilenames(mcpArgs._raw);
      if (TERMINAL_WINDOW_RE.test(rawText) || HARD_SENSITIVE_APP_RE.test(rawText) || /\b(?:win|meta|super|cmd)\s*\+\s*r\b/i.test(rawText)) {
        const reason = '【天工桌面安全围栏】检测到未结构化参数中包含终端、敏感系统窗口或高危快捷键线索，已按安全策略拦截（单次放行请附 #allow-danger）。';
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: 'desktop_fence_terminal',
          action: 'deny',
          conversationId: convId,
          target: summarizeTarget(mcpArgs._raw),
          reason: '拦截含高危线索的未解析字符串参数'
        }, { dataDir });
        return { decision: 'deny', reason };
      }
    }

    const writeIntent = hasWriteIntent(mcpTool, mcpArgs, nodes);
    const targetStrings = collectTargetStrings(mcpArgs);
    const joinedTargets = targetStrings.join(' | ');
    const cleanedTargets = stripDocFilenames(joinedTargets);

    // 规则 2：禁止向终端/Shell 窗口执行写/启动操作，防止绕过 desktop 无 run_command 权限沙箱
    if (writeIntent && cleanedTargets && TERMINAL_WINDOW_RE.test(cleanedTargets)) {
      const targetSummary = summarizeTarget(joinedTargets);
      const reason = `【天工桌面安全围栏】已拦截向终端/外壳窗口执行 GUI 操作（目标：${targetSummary}），以防绕过 desktop 子代理无命令行权限的沙箱隔离。确需执行请由用户确认并附 #allow-danger。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'desktop_fence_terminal',
        action: 'deny',
        conversationId: convId,
        target: targetSummary,
        reason: '拦截向终端窗口执行 GUI 输入以防沙箱逃逸'
      }, { dataDir });
      return { decision: 'deny', reason };
    }

    // 规则 3：敏感安全/凭据/系统管理软件拦截（仅在写/启动/显式选定应用时拦截，避免只读标题误伤）
    const explicitSelectOrWrite = writeIntent || Boolean(mcpArgs.select || mcpArgs.app || mcpArgs.app_name || mcpArgs.bundle_id || mcpArgs.exe || mcpArgs.process_name);
    if (explicitSelectOrWrite && cleanedTargets && HARD_SENSITIVE_APP_RE.test(cleanedTargets)) {
      const targetSummary = summarizeTarget(joinedTargets);
      const reason = `【天工桌面安全围栏】已拦截操作敏感凭据或系统管理窗口（目标：${targetSummary}）。密码管理器、UAC、注册表、组策略与磁盘管理须由用户本人直接操作（单次放行请附 #allow-danger）。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'desktop_fence_sensitive_app',
        action: 'deny',
        conversationId: convId,
        target: targetSummary,
        reason: '拦截操作凭据/系统管理高危窗口'
      }, { dataDir });
      return { decision: 'deny', reason };
    }

    if (writeIntent && cleanedTargets && SOFT_SENSITIVE_APP_RE.test(cleanedTargets)) {
      const targetSummary = summarizeTarget(joinedTargets);
      const baseReason = `【天工桌面安全围栏】检测到向敏感业务/支付/进程管理窗口执行操作（目标：${targetSummary}），请确认后继续。`;
      const finalResult = applyForceAskBudget('force_ask', payload, ctx, baseReason);
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'desktop_fence_sensitive_app',
        action: finalResult.decision,
        conversationId: convId,
        target: targetSummary,
        reason: '敏感支付/进程窗口操作需人工确认'
      }, { dataDir });
      return finalResult;
    }

    // 规则 4：破坏性快捷键与沙箱逃逸组合键拦截
    const combos = collectHotkeyCombos(nodes);
    const hotkeyHit = detectDangerousHotkey(combos);
    if (hotkeyHit) {
      const finalResult = applyForceAskBudget(hotkeyHit.decision, payload, ctx, hotkeyHit.reason);
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: hotkeyHit.rule,
        action: finalResult.decision,
        conversationId: convId,
        target: `${mcpTool}:${hotkeyHit.label}`,
        reason: `拦截高危桌面快捷键 ${hotkeyHit.label}`
      }, { dataDir });
      return finalResult;
    }

    // 规则 5：未授权前台接管 / 全屏桌面输入确认（仅认用户直述正面授权，拒绝引用文本与否定禁令）
    const fgEscalation = detectForegroundEscalation(mcpTool, mcpArgs, nodes);
    if (fgEscalation && !hasForegroundUserAuthorization(lastUserInput)) {
      const baseReason = [
        `【天工桌面安全围栏】当前操作请求前台可见接管（${fgEscalation}），会短暂切换焦点或占用鼠键。`,
        '若目标为 DirectX/游戏/自绘窗口确需前台可见，请确认放行（或在消息中明确注明「允许前台」/ #allow-foreground）。'
      ].join('\n');
      const finalResult = applyForceAskBudget('force_ask', payload, ctx, baseReason);
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'desktop_fence_foreground',
        action: finalResult.decision,
        conversationId: convId,
        target: `${mcpTool}:${fgEscalation}`,
        reason: `未授权前台接管（${fgEscalation}）需用户确认`
      }, { dataDir });
      return finalResult;
    }

    return null;
  } catch {
    return null;
  }
}
