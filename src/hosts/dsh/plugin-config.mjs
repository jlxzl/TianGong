/**
 * 插件配置说明（供宿主 Config 编辑器与文档使用）：
 *
 *   - workspace：默认工作区，缺省按会话目录；
 *   - dataDir / tiangongHome：独立数据目录与天工库根，缺省跟随宿主；
 *   - budget.cny / budget.usd：余额低于该值时提醒一次（仅在余额可得时生效）。
 *
 * 这里只导出 JSON Schema 片段，真正的读取在 runtime.config() 与 balance.budgetOf。
 */

export const CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', description: '默认工作区目录（缺省按会话目录）' },
    dataDir: { type: 'string', description: '天工插件数据目录' },
    tiangongHome: { type: 'string', description: '共享天工库根目录' },
    profile: { type: 'string', description: '宿主 profile 名，仅用于诊断展示' },
    budget: {
      type: 'object',
      additionalProperties: false,
      description: '余额阈值（仅余额可得时提醒）',
      properties: {
        cny: { type: 'number', minimum: 0, description: '人民币余额阈值' },
        usd: { type: 'number', minimum: 0, description: '美元余额阈值' }
      }
    }
  }
});
