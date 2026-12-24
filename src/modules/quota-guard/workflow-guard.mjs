/**
 * 天工（TianGong）run_workflow 批量工作流脚本分析、模型路由接管与安全预检模块
 * - 零第三方依赖、全链路 Fail-Open（遇不可解析或缺失外部脚本时不阻断正常流程，仅对明确命中规则生效）
 * - 平衡括号 Python 扫描器严格跳过字符串字面量与 # 注释，安全识别并改写顶层 agent(...) 调用的 model 参数
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { unboundGateway } from '../../core/gateway-models.mjs';
import {
  classifyLightweightModel,
  formatHostSubagentModelArg,
  isSameNormalizedModel,
  isThirdPartyModel,
  isValidSubagentTargetModel,
  normalizeModelId
} from '../../core/models.mjs';
import { redactCredentialText } from '../../core/privacy-redact.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasEscapeHatch } from './helpers.mjs';
import { evaluateSafetyFence } from './safety-fence.mjs';

const MAX_SCRIPT_INSPECT_BYTES = 256 * 1024;
const EXPLICIT_PRESERVED_TIERS = new Set(['pro', 'flash_lite', 'flash-lite']);
const REWRITABLE_MODEL_VALUES = new Set(['', 'flash', 'inherit', 'default', 'auto', 'none']);

function isIdentChar(ch) {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function unquotePythonString(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = /^(?:[rRuUbBfF]{0,2})("""|'''|"|')([\s\S]*)\1$/.exec(s);
  if (!m) return null;
  const prefix = s.slice(0, s.indexOf(m[1])).toLowerCase();
  if (prefix.includes('f')) return null; // f-string 不是纯静态字面量
  const body = m[2];
  if (prefix.includes('r')) return body;
  const PY_ESCAPES = { n: '\n', r: '\r', t: '\t', "'": "'", '"': '"', '\\': '\\' };
  return body.replace(/\\([nrt'"\\])/g, (_, ch) => PY_ESCAPES[ch]);
}

function skipPythonString(src, i) {
  const quote = src[i];
  if (src[i + 1] === quote && src[i + 2] === quote) {
    let p = i + 3;
    while (p < src.length) {
      if (src[p] === '\\') {
        p += 2;
        continue;
      }
      if (src[p] === quote && src[p + 1] === quote && src[p + 2] === quote) {
        return p + 3;
      }
      p += 1;
    }
    return src.length;
  }
  let p = i + 1;
  while (p < src.length) {
    if (src[p] === '\\') {
      p += 2;
      continue;
    }
    if (src[p] === quote) return p + 1;
    if (src[p] === '\n') return p + 1;
    p += 1;
  }
  return src.length;
}

function skipPythonComment(src, i) {
  let p = i;
  while (p < src.length && src[p] !== '\n') p += 1;
  return p;
}

/**
 * 剥离 Python # 注释并替换为等长空格（严格保留字符串字面量与换行符，确保字符偏移与原源码完全对齐）
 */
function maskPythonComments(src) {
  const text = String(src || '');
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '#') {
      const end = skipPythonComment(text, i);
      out += ' '.repeat(end - i);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipPythonString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(src, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i += 1) {
    if (src[i] === '\n') line += 1;
  }
  return line;
}

function findMatchingDelim(src, openIdx, openCh, closeCh) {
  let depth = 1;
  let p = openIdx + 1;
  while (p < src.length && depth > 0) {
    const c = src[p];
    if (c === '"' || c === "'") {
      p = skipPythonString(src, p);
      continue;
    }
    if (c === openCh) depth += 1;
    else if (c === closeCh) depth -= 1;
    p += 1;
  }
  return depth === 0 ? p - 1 : -1;
}

/**
 * 词法级提取脚本中由 args 派生的模型读取与变量绑定（跳过所有字符串字面量与注释，不受空白长度限制且不误扫其他参数的默认值文本）
 */
function extractArgsModelBindings(commentMaskedSrc) {
  const text = String(commentMaskedSrc || '');
  const varMap = new Map();
  // 网关只认可可静态确认的只读取值。记录标识符位置，排除字符串与注释。
  const references = new Map();
  const argsToVerify = new Set();
  let usesArgsModelDirectly = false;

  const findAssignedVarBefore = (pos) => {
    const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
    const prefix = text.slice(lineStart, pos);
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/.exec(prefix);
    return m ? m[1] : '';
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipPythonString(text, i);
      continue;
    }
    if (isIdentChar(ch) && !/[0-9]/.test(ch)) {
      const start = i;
      while (i < text.length && isIdentChar(text[i])) i += 1;
      const name = text.slice(start, i);
      if (!references.has(name)) references.set(name, []);
      references.get(name).push(start);
      if (name !== 'args') continue;
      let prev = start - 1;
      while (prev >= 0 && /[ \t]/.test(text[prev])) prev -= 1;
      if (prev >= 0 && text[prev] === '.') continue;

      let p = i;
      while (p < text.length && /\s/.test(text[p])) p += 1;
      if (text[p] === '.') {
        if (!/^\.\s*(?:get|keys|items|values|copy)\s*\(/.test(text.slice(p))) argsToVerify.add(start);
        p += 1;
        while (p < text.length && /\s/.test(text[p])) p += 1;
        if (text.slice(p, p + 3) === 'get' && !isIdentChar(text[p + 3])) {
          p += 3;
          while (p < text.length && /\s/.test(text[p])) p += 1;
          if (text[p] === '(') {
            const closeIdx = findMatchingDelim(text, p, '(', ')');
            if (closeIdx > p) {
              const callArgs = splitTopLevelArgs(text, p, closeIdx);
              if (callArgs.length >= 1) {
                const keyLit = unquotePythonString(callArgs[0].text.trim());
                if (keyLit === 'model' || keyLit === 'Model') {
                  usesArgsModelDirectly = true;
                  const defVal = callArgs.length >= 2 ? unquotePythonString(callArgs[1].text.trim()) : null;
                  const varName = findAssignedVarBefore(start);
                  if (varName) {
                    varMap.set(varName, { at: start, key: keyLit, defaultLiteral: defVal, exact: callArgs.length <= 2 &&
                      (callArgs.length === 1 || defVal !== null || callArgs[1].text.trim() === 'None') && /^[ \t]*(?:$|\r?\n|;|#)/.test(text.slice(closeIdx + 1)) });
                  }
                }
              }
              i = closeIdx + 1;
              continue;
            }
          }
        }
      } else if (text[p] === '[') {
        const closeIdx = findMatchingDelim(text, p, '[', ']');
        if (closeIdx > p) {
          const keyLit = unquotePythonString(text.slice(p + 1, closeIdx).trim());
          // 动态键或模型键必须落在已解析的取值位置，不能靠 ] 后的单个符号推断读写。
          if (keyLit == null || keyLit === 'model' || keyLit === 'Model') argsToVerify.add(start);
          if (keyLit === 'model' || keyLit === 'Model') {
            usesArgsModelDirectly = true;
            const varName = findAssignedVarBefore(start);
            if (varName) {
              varMap.set(varName, { at: start, key: keyLit, defaultLiteral: null, exact: /^[ \t]*(?:$|\r?\n|;|#)/.test(text.slice(closeIdx + 1)) });
            }
          }
          i = closeIdx + 1;
          continue;
        }
      } else {
        argsToVerify.add(start);
      }
      continue;
    }
    i += 1;
  }

  for (const binding of varMap.values()) if (binding.exact) argsToVerify.delete(binding.at);
  return { varMap, usesArgsModelDirectly, argsToVerify, references };
}

function splitTopLevelArgs(src, openIdx, closeIdx) {
  const args = [];
  let start = openIdx + 1;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let i = openIdx + 1;

  while (i < closeIdx) {
    const ch = src[i];
    if (ch === '#') {
      i = skipPythonComment(src, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipPythonString(src, i);
      continue;
    }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket -= 1;
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace -= 1;
    else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      args.push({ start, end: i, text: src.slice(start, i) });
      start = i + 1;
    }
    i += 1;
  }
  if (start <= closeIdx) {
    const tail = src.slice(start, closeIdx);
    if (tail.trim()) {
      args.push({ start, end: closeIdx, text: tail });
    }
  }
  return args;
}

/**
 * 扫描 Python 脚本中所有顶层 agent(...) 与 call_tool(...) 调用
 */
export function scanWorkflowScript(src) {
  const rawText = String(src || '');
  // 注释等长替换为空格：严格保持字符偏移对齐，同时根除行尾 # 注释绕过字面量解析与尾随逗号误判
  const text = maskPythonComments(rawText);
  const { varMap, usesArgsModelDirectly, argsToVerify, references } = extractArgsModelBindings(text);
  const modelPositions = new Set();
  const agentCalls = [];
  const runCommandCalls = [];

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '#') {
      i = skipPythonComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipPythonString(text, i);
      continue;
    }
    if (isIdentChar(ch) && !/[0-9]/.test(ch)) {
      const identStart = i;
      while (i < text.length && isIdentChar(text[i])) i += 1;
      const ident = text.slice(identStart, i);
      if (ident !== 'agent' && ident !== 'call_tool') continue;
      // 排除属性调用（如 obj.agent(）与 def agent(
      let prev = identStart - 1;
      while (prev >= 0 && /[ \t]/.test(text[prev])) prev -= 1;
      if (prev >= 0 && text[prev] === '.') continue;
      if (ident === 'agent' && /\bdef\s+$/.test(text.slice(Math.max(0, identStart - 8), identStart))) continue;

      let p = i;
      while (p < text.length && /[ \t]/.test(text[p])) p += 1;
      if (text[p] !== '(') continue;

      // 寻找匹配的右括号
      const openIdx = p;
      let depth = 1;
      p += 1;
      while (p < text.length && depth > 0) {
        const c = text[p];
        if (c === '#') {
          p = skipPythonComment(text, p);
          continue;
        }
        if (c === '"' || c === "'") {
          p = skipPythonString(text, p);
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        p += 1;
      }
      if (depth !== 0) break;
      const closeIdx = p - 1;
      const parsedArgs = splitTopLevelArgs(text, openIdx, closeIdx);
      const line = lineNumberAt(text, identStart);

      if (ident === 'agent') {
        let modelArg = null;
        for (const arg of parsedArgs) {
          const kw = /^(\s*)model(\s*)=(\s*)([\s\S]*)$/.exec(arg.text);
          if (!kw) continue;
          const valOffset = arg.start + kw[1].length + 'model'.length + kw[2].length + 1 + kw[3].length;
          const rawVal = kw[4].trim();
          const valEnd = valOffset + rawVal.length;
          modelPositions.add(arg.start + kw[1].length);
          modelPositions.add(valOffset);
          const literal = unquotePythonString(rawVal);
          const isNone = rawVal === 'None';
          const directArgsMatch = /\bargs\s*(?:\.\s*get\s*\(\s*(['"])(model|Model)\1(?:\s*,\s*([^,)]+))?|\[\s*(['"])(model|Model)\4\s*\])/.exec(rawVal);
          const varBinding = !literal && !isNone && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawVal)
            ? varMap.get(rawVal) || null
            : null;
          const readsArgs = Boolean(directArgsMatch || varBinding);
          const argKey = directArgsMatch
            ? (directArgsMatch[2] || directArgsMatch[5] || 'model')
            : (varBinding?.key || '');
          const defaultLiteral = directArgsMatch
            ? (directArgsMatch[3] ? unquotePythonString(directArgsMatch[3].trim()) : null)
            : (varBinding?.defaultLiteral ?? null);

          modelArg = {
            argStart: arg.start,
            argEnd: arg.end,
            valStart: valOffset,
            valEnd,
            rawVal,
            literal,
            isNone,
            readsArgs,
            exactBinding: Boolean((varBinding?.exact && varBinding.at < identStart) || /^args\s*(?:\.\s*get\s*\(\s*(['"])(?:model|Model)\1\s*(?:,\s*(?:None|(['"])[\w./:-]*\2)\s*)?\)|\[\s*(['"])(?:model|Model)\3\s*\])$/.test(rawVal)),
            argKey,
            defaultLiteral
          };
          break;
        }

        if (modelArg?.exactBinding && /^args\s*\[/.test(modelArg.rawVal)) argsToVerify.delete(modelArg.valStart);
        agentCalls.push({
          line,
          openIdx,
          closeIdx,
          hasArgs: parsedArgs.length > 0,
          trailingComma: /,\s*$/.test(text.slice(openIdx + 1, closeIdx)),
          modelArg
        });
      } else if (ident === 'call_tool' && parsedArgs.length >= 1) {
        for (const arg of parsedArgs) {
          const keyword = /^(\s*)args\s*=(?!=)/.exec(arg.text);
          if (keyword) argsToVerify.delete(arg.start + keyword[1].length);
        }
        let firstTool = unquotePythonString(parsedArgs[0].text.trim());
        let cmdArgCandidates = parsedArgs.slice(1);
        if (!firstTool) {
          for (const arg of parsedArgs) {
            const nameKw = /^\s*(?:name|tool|tool_name)\s*=\s*([\s\S]*)$/.exec(arg.text);
            if (nameKw) {
              firstTool = unquotePythonString(nameKw[1].trim());
              if (firstTool) {
                cmdArgCandidates = parsedArgs.filter((a) => a !== arg);
                break;
              }
            }
          }
        }
        if (firstTool && firstTool.toLowerCase() === 'run_command') {
          for (const arg of cmdArgCandidates) {
            const kw = /^\s*(?:CommandLine|command|cmd)\s*=\s*([\s\S]*)$/.exec(arg.text);
            if (kw) {
              const cmdLit = unquotePythonString(kw[1].trim());
              if (cmdLit) runCommandCalls.push({ line, command: cmdLit });
              continue;
            }
            // 兼容位置字典或 args={"CommandLine": "..."} 写法
            const dictRe = /(['"])(?:CommandLine|command|cmd)\1\s*:\s*((?:[rRuUbBfF]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'))/g;
            let dm;
            while ((dm = dictRe.exec(arg.text)) !== null) {
              const cmdLit = unquotePythonString(dm[2]);
              if (cmdLit) runCommandCalls.push({ line, command: cmdLit });
            }
          }
        }
      }
      continue;
    }
    i += 1;
  }

  // 仅允许模型变量的一次简单赋值和 agent 的 model 参数。循环、解构或形参同名均不能证明来源。
  for (const { modelArg } of agentCalls) {
    if (!modelArg?.readsArgs) continue;
    const name = modelArg.rawVal;
    const binding = varMap.get(name);
    modelArg.exactBinding &&= !argsToVerify.size && (!binding || references.get(name).every(pos =>
      modelPositions.has(pos) || (pos < binding.at && /^\s*=\s*$/.test(text.slice(pos + name.length, binding.at)))));
  }
  return {
    agentCalls,
    runCommandCalls,
    usesArgsModel: usesArgsModelDirectly || varMap.size > 0 || agentCalls.some((c) => c.modelArg?.readsArgs),
    argsModelKeys: [...new Set([
      ...[...varMap.values()].map((v) => v.key),
      ...agentCalls.map((c) => c.modelArg?.argKey).filter(Boolean)
    ])]
  };
}

function parseRawWorkflowArgs(args) {
  const key = 'Args' in args ? 'Args' : ('args' in args ? 'args' : 'Args');
  const raw = args[key];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { key, wasString: false, present: true, obj: { ...raw } };
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { key, wasString: true, present: true, obj: { ...parsed } };
      }
    } catch {
      // 忽略损坏 JSON 字符串
    }
  }
  return { key, wasString: false, present: false, obj: {} };
}

function shouldRewriteModelValue(rawVal) {
  const clean = String(rawVal ?? '').trim();
  const lower = clean.toLowerCase();
  if (REWRITABLE_MODEL_VALUES.has(lower)) return true;
  if (EXPLICIT_PRESERVED_TIERS.has(lower)) return false;
  return false;
}

function extractWorkflowArrayFanout(parsedArgsObj) {
  if (parsedArgsObj && typeof parsedArgsObj === 'object') {
    for (const k of ['ids', 'files', 'items', 'chunks', 'targets', 'tasks']) {
      if (Array.isArray(parsedArgsObj[k]) && parsedArgsObj[k].length > 0) {
        return Math.min(500, parsedArgsObj[k].length);
      }
    }
  }
  return 0;
}

function estimateWorkflowFanoutCount(parsedArgsObj, scan) {
  const arrCount = extractWorkflowArrayFanout(parsedArgsObj);
  if (arrCount > 0) return arrCount;
  return Math.max(1, Math.min(500, scan?.agentCalls?.length || 1));
}

function applyInlineScriptModelRewrites(src, replacements) {
  if (!replacements.length) return src;
  // 按偏移量降序替换，确保前序偏移不漂移
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let out = src;
  for (const r of sorted) {
    out = out.slice(0, r.start) + r.text + out.slice(r.end);
  }
  return out;
}

/**
 * 评估 run_workflow 的安全围栏、3P 池禁用与模型路由接管
 * 返回：{ deny?, overwrite?, reason?, effectiveModel, fanoutCount }
 */
export function evaluateWorkflowGuard(payload, args, ctx) {
  const { settings, dataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const lastUserInput = String(payload?.lastUserInput || '');
  const conversationId = String(payload?.conversationId || '');

  const scriptKey = 'Script' in args ? 'Script' : ('script' in args ? 'script' : 'Script');
  const inlineScript = typeof args[scriptKey] === 'string' ? args[scriptKey] : '';
  const rawScriptPath = String(args.ScriptPath ?? args.scriptPath ?? '').trim();
  const isExternalScript = Boolean(rawScriptPath && !inlineScript);
  let scriptPath = rawScriptPath;
  if (isExternalScript && !isAbsolute(rawScriptPath)) {
    const baseCandidates = [
      payload?.cwd,
      payload?.workspaceRoot,
      ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [])
    ].filter((d) => typeof d === 'string' && d.trim());
    for (const baseDir of baseCandidates) {
      const candidate = resolve(baseDir, rawScriptPath);
      if (existsSync(candidate)) {
        scriptPath = candidate;
        break;
      }
    }
  }

  let scriptText = inlineScript;
  let externalScriptReadable = false;
  if (isExternalScript && existsSync(scriptPath)) {
    try {
      const st = statSync(scriptPath);
      if (st.isFile() && st.size <= MAX_SCRIPT_INSPECT_BYTES) {
        scriptText = readFileSync(scriptPath, 'utf8').replace(/^\uFEFF/, '');
        externalScriptReadable = true;
      }
    } catch {
      // 外部脚本不可读时 Fail-Open，仅对 Args 生效
    }
  }

  const parsedArgs = parseRawWorkflowArgs(args);
  const argsModelKey = 'Model' in parsedArgs.obj && !('model' in parsedArgs.obj) ? 'Model' : 'model';
  const rawArgsModel = String(parsedArgs.obj[argsModelKey] ?? '').trim();
  const scan = scriptText ? scanWorkflowScript(scriptText) : { agentCalls: [], runCommandCalls: [], usesArgsModel: false, argsModelKeys: [] };
  const fanoutCount = estimateWorkflowFanoutCount(parsedArgs.obj, scan);

  // 1. 禁切 3P 池防护（覆盖 Args.model 与脚本中所有 agent(..., model=...) 字面量及 args.get 默认值）
  if (qg.quota.blockThirdPartyPool && !hasEscapeHatch(lastUserInput, '#allow-3p')) {
    const requestedModels = [];
    if (rawArgsModel) requestedModels.push(rawArgsModel);
    for (const call of scan.agentCalls) {
      if (call.modelArg?.literal) requestedModels.push(call.modelArg.literal);
      if (call.modelArg?.readsArgs && !rawArgsModel && call.modelArg?.defaultLiteral) {
        requestedModels.push(call.modelArg.defaultLiteral);
      }
    }
    const thirdParty = requestedModels.find((m) => isThirdPartyModel(m));
    if (thirdParty) {
      const reason = [
        `【天工禁切 3P 防护】已拦截 run_workflow 使用第三方池模型 "${thirdParty}"。`,
        '请改用天工配置表中的 Gemini 具名模型，或在用户消息中加入 #allow-3p 临时放行。'
      ].join('\n');
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'block_3p_workflow',
        action: 'deny',
        conversationId,
        target: `run_workflow(${thirdParty})`,
        reason: `拦截工作流使用 3P 模型（${thirdParty}）`
      }, { dataDir });
      return { decision: 'deny', reason };
    }
  }

  // 2. 内嵌 call_tool("run_command", ...) 安全围栏预检
  if (scan.runCommandCalls.length > 0) {
    for (const rc of scan.runCommandCalls) {
      const fenceRes = evaluateSafetyFence(payload, { CommandLine: rc.command }, ctx);
      if (fenceRes) return fenceRes;
    }
  }

  // 3. 工作流模型路由与 flash 接管
  const routingEnabled = Boolean(
    qg.modelRouting.overrideSubagentFlash || qg.modelRouting.enforceResearchSubagentFlash
  );
  const rawWorkflowTarget = qg.modelRouting.workflowModel || qg.modelRouting.researchSubagentModel;
  if (qg.modelRouting.gateway) {
    const { model, Model } = parsedArgs.obj;
    if ((isExternalScript && !externalScriptReadable) || (model != null && Model != null && model !== Model) ||
        (rawArgsModel && scan.argsModelKeys.some(key => parsedArgs.obj[key] !== rawArgsModel)) || scan.agentCalls.some(({ modelArg: ma }) =>
      ma && !ma.isNone && ma.literal === null && !ma.exactBinding)) {
      return { decision: 'deny', reason: '网关无法确认工作流模型，请统一使用 Args.model 或直接填写宿主档位。' };
    }
    const values = [model, Model, ...scan.agentCalls.flatMap(c => [c.modelArg?.literal, c.modelArg?.defaultLiteral])];
    if (values.some(v => v && !['inherit', 'flash', 'flash_lite', 'pro'].includes(v))) {
      return { decision: 'deny', reason: '网关工作流请使用宿主档位 inherit、flash、flash_lite、pro。' };
    }
  }
  const targetModel = qg.modelRouting.gateway ? rawWorkflowTarget : isValidSubagentTargetModel(rawWorkflowTarget, { dataDir })
    ? normalizeModelId(rawWorkflowTarget)
    : '';
  const hostTargetArg = qg.modelRouting.gateway ? targetModel : targetModel ? formatHostSubagentModelArg(targetModel, { dataDir }) : '';

  if (!routingEnabled || !hostTargetArg) {
    const effective = rawArgsModel || scan.agentCalls.find((c) => c.modelArg?.literal)?.modelArg?.literal || '';
    return { effectiveModel: effective, fanoutCount };
  }

  if (qg.modelRouting.gateway && targetModel === unboundGateway) {
    const needsRoute = scan.agentCalls.some(({ modelArg: ma }) => !ma || ma.isNone ||
      (ma.readsArgs ? !rawArgsModel || shouldRewriteModelValue(rawArgsModel) : shouldRewriteModelValue(ma.literal)));
    if (needsRoute) {
      const reason = `工作流模型 ${qg.gatewayRouting.workflowModel || '未选择'} 未绑定，请在 Magpie 配置相同模型和思考强度后刷新。`;
      appendEvent({ ts: now, event: 'PreToolUse', rule: 'gateway_model_unbound', action: 'deny', conversationId, target: 'run_workflow', reason }, { dataDir });
      return { decision: 'deny', reason };
    }
    return { effectiveModel: rawArgsModel || scan.agentCalls[0]?.modelArg?.literal || '', fanoutCount };
  }
  const overwrite = {};
  const rewriteNotes = [];
  let effectiveModel = rawArgsModel;

  // 3A. 处理 Args.model（显式传 flash/inherit/空，或脚本通过 args 读取 model 但 Args 未给具名模型）
  const argsHasExplicitModel = Boolean(rawArgsModel) && !shouldRewriteModelValue(rawArgsModel);
  const argsNeedsRewrite = Boolean(
    (rawArgsModel && shouldRewriteModelValue(rawArgsModel)) ||
    (!rawArgsModel && scan.usesArgsModel)
  );
  if (argsNeedsRewrite && !(qg.modelRouting.gateway ? rawArgsModel === targetModel : isSameNormalizedModel(rawArgsModel, targetModel))) {
    const nextArgsObj = { ...parsedArgs.obj };
    const targetKeys = scan.argsModelKeys.length > 0 ? scan.argsModelKeys : [argsModelKey];
    for (const k of targetKeys) {
      nextArgsObj[k] = hostTargetArg;
    }
    overwrite[parsedArgs.key] = parsedArgs.wasString ? JSON.stringify(nextArgsObj) : nextArgsObj;
    rewriteNotes.push(`Args.${targetKeys[0]}: ${rawArgsModel || '未指定'} -> ${hostTargetArg}`);
    effectiveModel = targetModel;
  } else if (argsHasExplicitModel) {
    effectiveModel = rawArgsModel;
  }

  // 3B. 检查脚本中不受 Args.model 控制的 agent(...) 调用（硬编码 flash/inherit/None 或省略 model=）
  const inlineReplacements = [];
  const externalViolations = [];
  let lightweightCallCount = 0;
  const targetIsLightweight = Boolean(classifyLightweightModel(targetModel));
  const argsModelIsLightweight = argsNeedsRewrite ? targetIsLightweight : Boolean(classifyLightweightModel(rawArgsModel));
  for (const call of scan.agentCalls) {
    const ma = call.modelArg;
    if (ma?.readsArgs) {
      // 由 Args.model 控制，已在 3A 改写或保留显式具名模型
      if (argsModelIsLightweight) lightweightCallCount += 1;
      continue;
    }
    if (!ma) {
      // 省略 model=，默认继承主会话高价模型
      if (isExternalScript) {
        externalViolations.push(`L${call.line}（省略 model 参数，默认继承主会话高价模型）`);
      } else {
        const prefix = call.hasArgs ? (call.trailingComma ? ' ' : ', ') : '';
        inlineReplacements.push({
          start: call.closeIdx,
          end: call.closeIdx,
          text: `${prefix}model=${JSON.stringify(hostTargetArg)}`
        });
        if (targetIsLightweight) lightweightCallCount += 1;
      }
      continue;
    }
    if (qg.modelRouting.gateway && ma.literal === targetModel) {
      effectiveModel ||= targetModel;
      if (targetIsLightweight) lightweightCallCount += 1;
      continue;
    }
    if (ma.isNone || (ma.literal !== null && shouldRewriteModelValue(ma.literal))) {
      const orig = ma.isNone ? 'None' : ma.literal;
      if (isExternalScript) {
        externalViolations.push(`L${call.line}（model=${JSON.stringify(orig)}）`);
      } else {
        if (!isSameNormalizedModel(orig, targetModel)) {
          inlineReplacements.push({
            start: ma.valStart,
            end: ma.valEnd,
            text: JSON.stringify(hostTargetArg)
          });
        }
        if (targetIsLightweight) lightweightCallCount += 1;
      }
      continue;
    }
    if (ma.literal) {
      const isLw = Boolean(classifyLightweightModel(ma.literal));
      if (isLw) lightweightCallCount += 1;
      if (!effectiveModel || (isLw && !classifyLightweightModel(effectiveModel))) {
        effectiveModel = ma.literal;
      }
    }
  }
  const arrayFanout = extractWorkflowArrayFanout(parsedArgs.obj);
  const resolvedFanoutCount = arrayFanout > 0
    ? arrayFanout
    : (lightweightCallCount > 0 ? Math.min(500, lightweightCallCount) : fanoutCount);

  if (isExternalScript && externalScriptReadable && externalViolations.length > 0) {
    const fileLabel = basename(scriptPath);
    const reason = [
      `【天工工作流模型门禁】外部工作流脚本 "${redactCredentialText(fileLabel)}" 存在硬编码轻量档位或省略 model 参数：`,
      ...externalViolations.slice(0, 6).map((v) => `- ${v}`),
      `PreToolUse 无法代写磁盘脚本，请将上述 agent(...) 改为读取 args.get("model")（由天工自动注入 ${hostTargetArg}）或直接显式写成 model="${hostTargetArg}" 后重试（显式指定 pro / flash_lite 或具名模型时不会拦截）。`
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'enforce_workflow_model',
      action: 'deny',
      conversationId,
      target: `run_workflow(${redactCredentialText(fileLabel)})`,
      reason: `外部工作流脚本 ${redactCredentialText(fileLabel)} 未显式指定具名模型（${externalViolations.length} 处）`
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  if (inlineReplacements.length > 0 && inlineScript) {
    overwrite[scriptKey] = applyInlineScriptModelRewrites(inlineScript, inlineReplacements);
    rewriteNotes.push(`Script 内 ${inlineReplacements.length} 处 agent() -> ${hostTargetArg}`);
    effectiveModel = targetModel;
  }

  if (Object.keys(overwrite).length > 0) {
    const desc = redactCredentialText(args.Description ?? args.description ?? (scriptPath ? basename(scriptPath) : 'workflow')).trim().slice(0, 48);
    const reason = `【天工模型改写·接管工作流模型】run_workflow（${desc || 'workflow'}）已按天工配置接管为固定具名模型 ${hostTargetArg}（${rewriteNotes.join('；')}；显式指定 pro/flash_lite 或具名模型时不会被覆盖）。`;
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'override_workflow_model',
      action: 'overwrite',
      conversationId,
      target: `run_workflow(${desc || 'script'} -> ${hostTargetArg})`,
      reason: `接管工作流模型（${rewriteNotes.join('；')}）`
    }, { dataDir });
    return {
      decision: 'allow',
      overwrite,
      reason,
      effectiveModel: targetModel,
      fanoutCount: resolvedFanoutCount
    };
  }

  return { effectiveModel, fanoutCount: resolvedFanoutCount };
}
