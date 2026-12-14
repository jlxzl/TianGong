/**
 * DSH 原生记忆工具：把共享操作层的 5 个 memory_* 注册成宿主 ToolDefinition。
 *
 * 与 Antigravity 的 MCP 注册共用同一份 MEMORY_TOOL_SPECS（描述、JSON Schema、执行与文案），
 * 这里只做三件事：补默认工作区、把中性结果转成 DSH 工具返回值、把失败转成模型可见的错误。
 */

import { MEMORY_TOOL_SPECS } from '../../../operations/memory-tools.mjs';
import { resolveCallWorkspace } from '../runtime.mjs';
import { markMemoryIndexDirty } from '../memory-index-sync.mjs';
import { workspaceHash } from '../../../core/workspace-key.mjs';

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '给模型读的结果文本' }
  },
  required: ['text'],
  additionalProperties: false
};

function withWorkspaceRoot(args, ctx, exec) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  if (typeof input.workspaceRoot === 'string' && input.workspaceRoot.trim()) return input;
  const workspace = resolveCallWorkspace(ctx, exec, '');
  if (workspace) input.workspaceRoot = workspace;
  return input;
}

export function registerMemoryTools(ctx, runtime) {
  const disposers = [];
  for (const spec of MEMORY_TOOL_SPECS) {
    try {
      disposers.push(ctx.tools.register({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: {
          schema: OUTPUT_SCHEMA,
          render(_args, value) {
            const text = value && typeof value.text === 'string' ? value.text : '';
            return [{ type: 'text', text }];
          }
        },
        async execute(args, exec) {
          const input = withWorkspaceRoot(args, ctx, exec);
          const result = await spec.run(input, {
            dataDir: runtime.host.dataDir,
            ...(runtime.host.tiangongHome ? { tiangongHome: runtime.host.tiangongHome } : {})
          });
          if (!result || !result.ok) {
            const message = result && typeof result.text === 'string' && result.text
              ? result.text
              : `${spec.title || spec.name}失败`;
            const error = new Error(message);
            error.code = result && result.structured && result.structured.code ? String(result.structured.code) : 'MEMORY_TOOL_FAILED';
            throw error;
          }
          runtime.logger.log('tool/memory', { name: spec.name, ids: result.structured && result.structured.id ? [result.structured.id] : undefined });
          // 写入后把该工作区的送达索引标记为过期，下一次 pre-step 会重建一次。
          if (input.workspaceRoot && /^memory_(save|update|forget)$/.test(spec.name)) {
            try {
              markMemoryIndexDirty(workspaceHash(input.workspaceRoot, { requireExists: false }));
            } catch {
              // 哈希失败时跳过标记，不影响工具结果
            }
          }
          return { text: String(result.text || '') };
        }
      }));
    } catch (error) {
      runtime.logger.log('tool/memory-register-failed', { name: spec.name, error: String(error && error.message ? error.message : error) });
    }
  }
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}
