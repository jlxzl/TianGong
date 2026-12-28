/**
 * 天工（TianGong Guard）OpenAI Codex 桌面端钩子适配入口
 * - 基于 Phase 0 实测契约（OpenAI.Codex 26.1215 / codex-cli 0.179.0-alpha.5.1 档位 A 全 5 事件）
 * - 全链路 Fail-Open：任何异常不阻断 Codex 运行，始终优雅退出 0
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handlePortableHookEvent } from '../../portable/engine.mjs';

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function hasAgentsManagedBlock(codexHome) {
  try {
    const p = join(codexHome, 'AGENTS.md');
    if (!existsSync(p)) return false;
    const text = readFileSync(p, 'utf8');
    return text.includes('<!-- TIANGONG-GUARD:START -->') && text.includes('<!-- TIANGONG-GUARD:END -->');
  } catch {
    return false;
  }
}

export function resolveCodexRuntimePaths(runtimeRootOverride = '') {
  let root = String(runtimeRootOverride || process.env.TIANGONG_CODEX_ROOT || '').trim();
  if (!root) {
    try {
      const here = dirname(fileURLToPath(import.meta.url));
      const parent = resolve(here, '..');
      if (existsSync(join(parent, 'dist', 'ui-audit-cli.mjs')) || existsSync(join(here, 'ui-audit-cli.mjs'))) {
        root = parent;
      } else {
        root = join(homedir(), '.tiangong', 'adapters', 'codex');
      }
    } catch {
      root = join(homedir(), '.tiangong', 'adapters', 'codex');
    }
  }
  const cleanRoot = toPosix(resolve(root)).replace(/\/+$/, '');
  const codexHome = toPosix(resolve(String(process.env.CODEX_HOME || join(homedir(), '.codex')))).replace(/\/+$/, '');

  const uiCraftInstalled = `${codexHome}/skills/tiangong-ui-craft/SKILL.md`;
  const reviewInstalled = `${codexHome}/skills/tiangong-review/SKILL.md`;
  const resolveCodexSkill = (dirName) => {
    const installed = `${codexHome}/skills/${dirName}/SKILL.md`;
    return existsSync(installed) ? installed : `${cleanRoot}/skills/${dirName}/SKILL.md`;
  };

  return {
    codexHome,
    runtimeRoot: cleanRoot,
    sessionRulesPath: `${cleanRoot}/rules/portable-core.md`,
    uiCraftSkillPath: existsSync(uiCraftInstalled) ? uiCraftInstalled : `${cleanRoot}/skills/tiangong-ui-craft/SKILL.md`,
    reviewSkillPath: existsSync(reviewInstalled) ? reviewInstalled : `${cleanRoot}/skills/tiangong-review/SKILL.md`,
    uiAuditCliPath: `${cleanRoot}/dist/ui-audit-cli.mjs`,
    hygieneAuditCliPath: `${cleanRoot}/dist/hygiene-audit-cli.mjs`,
    verificationCliPath: `${cleanRoot}/dist/verification-cli.mjs`,
    contextOpsCliPath: `${cleanRoot}/dist/context-ops-cli.mjs`,
    kbSkillPaths: {
      audit: resolveCodexSkill('tiangong-kb-audit'),
      init: resolveCodexSkill('tiangong-kb-init'),
      sync: resolveCodexSkill('tiangong-kb-sync')
    }
  };
}

/**
 * 纯函数式 Codex 钩子转换器（便于单测与 CLI 共用）
 * - Codex 全局规则默认写入 ~/.codex/AGENTS.md 托管块；若检测到未写入托管块，则自动在 SessionStart 兜底注入规则
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function runCodexHookAdapter(eventName, rawPayload = {}, options = {}) {
  try {
    const payload = rawPayload && typeof rawPayload === 'object' ? { ...rawPayload } : {};
    const effectiveEvent = String(eventName || payload.hook_event_name || payload.hookEventName || '').trim();
    if (!effectiveEvent) return { exitCode: 0, stdout: '', stderr: '' };

    const runtimePaths = options.runtimePaths || resolveCodexRuntimePaths(options.runtimeRoot);
    const defaultInjectRules = !hasAgentsManagedBlock(runtimePaths.codexHome || join(homedir(), '.codex'));
    const res = handlePortableHookEvent('codex', effectiveEvent, payload, {
      ...options,
      injectSessionRules: options.injectSessionRules ?? defaultInjectRules,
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
    const out = runCodexHookAdapter(cliEvent, payload);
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
