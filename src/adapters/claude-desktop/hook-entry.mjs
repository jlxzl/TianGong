/**
 * 天工（TianGong Guard）Claude 桌面端（内置 Claude Code 2.1.x）钩子适配入口
 * - 全链路 Fail-Open：任何异常不阻断 Claude 运行，始终优雅退出 0
 * - 支持事件：SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Stop
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handlePortableHookEvent } from '../../portable/engine.mjs';

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

export function resolveClaudeRuntimePaths(pluginRootOverride = '') {
  let root = String(pluginRootOverride || process.env.CLAUDE_PLUGIN_ROOT || '').trim();
  if (!root) {
    try {
      const here = dirname(fileURLToPath(import.meta.url));
      const parent = resolve(here, '..');
      if (existsSync(join(parent, '.claude-plugin', 'plugin.json')) || existsSync(join(parent, 'skills'))) {
        root = parent;
      } else {
        root = here;
      }
    } catch {
      root = process.cwd();
    }
  }
  const cleanRoot = toPosix(resolve(root)).replace(/\/+$/, '');
  return {
    runtimeRoot: cleanRoot,
    sessionRulesPath: `${cleanRoot}/rules/portable-core.md`,
    uiCraftSkillPath: `${cleanRoot}/skills/ui-craft/SKILL.md`,
    reviewSkillPath: `${cleanRoot}/skills/review/SKILL.md`,
    uiAuditCliPath: `${cleanRoot}/dist/ui-audit-cli.mjs`,
    hygieneAuditCliPath: `${cleanRoot}/dist/hygiene-audit-cli.mjs`,
    verificationCliPath: `${cleanRoot}/dist/verification-cli.mjs`,
    contextOpsCliPath: `${cleanRoot}/dist/context-ops-cli.mjs`,
    kbSkillPaths: {
      audit: `${cleanRoot}/skills/kb-audit/SKILL.md`,
      init: `${cleanRoot}/skills/kb-init/SKILL.md`,
      sync: `${cleanRoot}/skills/kb-sync/SKILL.md`
    }
  };
}

/**
 * 若 Stop 载荷未直传 last_assistant_message，按需尾读 Claude transcript_path（上限 64KB）提取最新助手文本
 */
export function extractLastAssistantTextFromClaudeTranscript(transcriptPath) {
  try {
    const p = String(transcriptPath || '').trim();
    if (!p || !existsSync(p)) return '';
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0) return '';
    const maxBytes = 65536;
    const readSize = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - readSize);
    const buf = Buffer.alloc(readSize);
    const fd = openSync(p, 'r');
    try {
      readSync(fd, buf, 0, readSize, offset);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split(/\r?\n/).reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const role = String(obj?.message?.role ?? obj?.role ?? obj?.type ?? '').toLowerCase();
      if (role !== 'assistant') continue;
      const content = obj?.message?.content ?? obj?.content;
      if (typeof content === 'string' && content.trim()) return content;
      if (Array.isArray(content)) {
        const text = content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
          .trim();
        if (text) return text;
      }
    }
  } catch {
    // Fail-Open
  }
  return '';
}

/**
 * 纯函数式 Claude 钩子转换器（便于单测与 CLI 共用）
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function runClaudeHookAdapter(eventName, rawPayload = {}, options = {}) {
  try {
    const payload = rawPayload && typeof rawPayload === 'object' ? { ...rawPayload } : {};
    const effectiveEvent = String(eventName || payload.hook_event_name || payload.hookEventName || '').trim();
    if (!effectiveEvent) return { exitCode: 0, stdout: '', stderr: '' };

    if (
      effectiveEvent === 'Stop' &&
      !payload.last_assistant_message &&
      !payload.lastAssistantMessage &&
      payload.transcript_path
    ) {
      const extracted = extractLastAssistantTextFromClaudeTranscript(payload.transcript_path);
      if (extracted) payload.last_assistant_message = extracted;
    }

    const runtimePaths = options.runtimePaths || resolveClaudeRuntimePaths(options.pluginRoot);
    const res = handlePortableHookEvent('claude', effectiveEvent, payload, {
      ...options,
      injectSessionRules: options.injectSessionRules ?? true,
      runtimePaths
    });

    if (res.action === 'block') {
      const reason = String(res.reason || '已被天工门禁拦截。');
      if (effectiveEvent === 'PreToolUse') {
        return { exitCode: 2, stdout: '', stderr: reason + '\n' };
      }
      if (effectiveEvent === 'Stop') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ decision: 'block', reason }) + '\n',
          stderr: ''
        };
      }
      return { exitCode: 2, stdout: '', stderr: reason + '\n' };
    }

    if (res.additionalContext) {
      if (effectiveEvent === 'SessionStart' || effectiveEvent === 'UserPromptSubmit' || effectiveEvent === 'PostToolUse') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: effectiveEvent,
              additionalContext: res.additionalContext
            }
          }) + '\n',
          stderr: ''
        };
      }
    }

    return { exitCode: 0, stdout: '', stderr: '' };
  } catch {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
}

function readStdinUtf8() {
  return new Promise((resolveStdin) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { raw += c; });
    process.stdin.on('end', () => resolveStdin(raw));
    process.stdin.on('error', () => resolveStdin(''));
  });
}

export async function runCli(eventOverride = '') {
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  const cliEvent = eventOverride || process.argv[2] || '';
  try {
    const raw = await readStdinUtf8();
    let payload = {};
    try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { payload = {}; }
    const out = runClaudeHookAdapter(cliEvent, payload);
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
    process.exitCode = out.exitCode;
  } catch {
    process.exitCode = 0;
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runCli().catch(() => { process.exitCode = 0; });
}
