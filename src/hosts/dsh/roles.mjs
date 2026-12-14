/**
 * DSH 角色配表：把天工的角色划分映射到 DeepSeek Harness 可用的模型与权限。
 *
 * Antigravity 版把角色绑死到固定 Gemini 型号（主力 / 审查 / Flash 等）。DSH 版不写死型号：
 * 角色只声明「职责 + 需要的能力」，实际模型取当前会话可用的默认模型；
 * 只有一个可用模型时也能全部执行，只是不再分流到不同型号。
 */

import { classifyLightweightModel } from '../../core/models.mjs';

/** 角色表：DSH 版不绑定具体型号，只描述职责与权限需求。 */
export const DSH_ROLE_TABLE = Object.freeze([
  {
    id: 'main',
    label: '主力',
    purpose: '实现与推进主任务：读写代码、跑命令、写文档。',
    needs: { write: true, tools: true, longContext: true },
    preset: 'standard'
  },
  {
    id: 'review',
    label: '审查',
    purpose: '只读审查 diff 与证据，正交于实现者。',
    needs: { write: false, tools: true, longContext: true },
    preset: 'chat'
  },
  {
    id: 'visual',
    label: '视觉',
    purpose: '界面与工艺检视：四态、主题令牌、动效与无障碍。',
    needs: { write: false, tools: true, longContext: false },
    preset: 'chat'
  },
  {
    id: 'implementer',
    label: '实施',
    purpose: '按施工说明执行单个切片，边界清晰、可自测。',
    needs: { write: true, tools: true, longContext: false },
    preset: 'standard'
  },
  {
    id: 'fixer',
    label: '修复',
    purpose: '按失败样例定位并修复回归。',
    needs: { write: true, tools: true, longContext: false },
    preset: 'standard'
  },
  {
    id: 'monitor',
    label: '监控',
    purpose: '只读观察长任务与后台状态，向主会话汇报变化。',
    needs: { write: false, tools: true, longContext: false },
    preset: 'chat'
  },
  {
    id: 'research',
    label: '只读调研',
    purpose: '只读检索与比较，不落地写操作。',
    needs: { write: false, tools: true, longContext: true },
    preset: 'chat'
  }
]);

const ROLE_ALIASES = Object.freeze({
  l1: 'main',
  l2: 'implementer',
  auditor: 'review',
  'final-auditor': 'review',
  explore: 'research',
  monitor: 'monitor',
  narrator: 'monitor'
});

function cleanModel(selection) {
  if (!selection || typeof selection !== 'object') return null;
  const provider = String(selection.provider || '').trim();
  const model = String(selection.model || '').trim();
  if (!provider || !model) return null;
  return { provider, model, reasoningEffort: selection.reasoningEffort || undefined };
}

/**
 * 解析一个角色的执行配置。
 * @param {string} roleId 角色 id 或别名
 * @param {object} options { modelSelection, presets, availableModels }
 */
export function resolveRole(roleId, options = {}) {
  const raw = String(roleId || '').trim().toLowerCase();
  const id = ROLE_ALIASES[raw] || raw;
  const role = DSH_ROLE_TABLE.find((item) => item.id === id);
  if (!role) {
    return {
      found: false,
      roleId: raw,
      reason: `未知角色：${raw}`,
      available: DSH_ROLE_TABLE.map((item) => item.id)
    };
  }
  const model = cleanModel(options.modelSelection);
  const presets = Array.isArray(options.presets) ? options.presets : [];
  const preset = role.preset && presets.includes(role.preset) ? role.preset : presets[0] || '';
  const lightweight = model ? classifyLightweightModel(model.model) : null;
  return {
    found: true,
    roleId: role.id,
    label: role.label,
    purpose: role.purpose,
    needs: role.needs,
    preset,
    model,
    modelKind: lightweight ? 'lightweight' : model ? 'standard' : 'unknown',
    degraded: !model,
    note: model
      ? '角色不绑定固定型号，使用当前会话可用模型。'
      : '当前宿主没有可用模型选择：角色仍可执行，但无法分流到不同型号。'
  };
}

/** 列出全部角色及当前解析结果（供控制台与文档使用）。 */
export function listRoles(options = {}) {
  return DSH_ROLE_TABLE.map((role) => resolveRole(role.id, options));
}
