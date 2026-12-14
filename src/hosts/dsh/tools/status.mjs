/**
 * DSH 工具注册：宿主诊断工具。
 *
 * 所有工具都通过 ctx.tools.register 注册，返回 ToolDefinition：
 * parameters 是 JSON Schema，output.schema 描述返回值，render 负责转成模型可见文本。
 */

const STATUS_SCHEMA = {
  type: 'object',
  properties: {
    hostId: { type: 'string', description: '宿主标识，固定为 dsh' },
    profile: { type: 'string', description: '当前 DSH profile 名，未由 profile 启动时为空串' },
    pluginVersion: { type: 'string', description: '天工插件版本' },
    dshVersion: { type: 'string', description: 'DSH 宿主版本（可获取时）' },
    node: { type: 'string', description: 'Node/Electron 运行时版本' },
    enabled: { type: 'boolean', description: '天工总开关是否开启' },
    subsystems: {
      type: 'object',
      properties: {
        ready: { type: 'array', items: { type: 'string' } },
        failed: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, message: { type: 'string' } },
            required: ['id', 'message'],
            additionalProperties: false
          }
        }
      },
      required: ['ready', 'failed'],
      additionalProperties: false
    }
  },
  required: ['hostId', 'profile', 'pluginVersion', 'dshVersion', 'node', 'enabled', 'subsystems'],
  additionalProperties: false
};

function renderStatus(value) {
  const ready = value.subsystems.ready.join(', ') || '(none)';
  const failed = value.subsystems.failed.length
    ? value.subsystems.failed.map((item) => `${item.id}: ${item.message}`).join('; ')
    : '(none)';
  return [
    `宿主：${value.hostId}（profile: ${value.profile || '(none)'}）`,
    `版本：天工 ${value.pluginVersion} / DSH ${value.dshVersion || '(unknown)'} / ${value.node}`,
    `总开关：${value.enabled ? '开启' : '关闭'}`,
    `已装配子系统：${ready}`,
    `装配失败：${failed}`
  ].join('\n');
}

export function buildStatusValue(runtime) {
  const settings = runtime.settings();
  const describe = runtime.logger.describe();
  const status = runtime.status && typeof runtime.status.snapshot === 'function'
    ? runtime.status.snapshot()
    : { ready: [], failed: [] };
  return {
    hostId: describe.hostId,
    profile: describe.profile,
    pluginVersion: describe.pluginVersion,
    dshVersion: describe.dshVersion,
    node: describe.node,
    enabled: Boolean(settings && settings.enabled !== false),
    subsystems: {
      ready: status.ready,
      failed: status.failed
    }
  };
}

export function registerStatusTools(ctx, runtime) {
  const disposers = [];

  disposers.push(ctx.tools.register({
    name: 'tiangong_status',
    description: '查看天工 DSH 版的自检状态：宿主标识、profile、插件与宿主版本、总开关、已装配与装配失败的子系统。安装后排查问题时先调用它。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: STATUS_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: renderStatus(value) }];
      }
    },
    async execute() {
      const value = buildStatusValue(runtime);
      runtime.logger.log('tool/tiangong_status', { profile: value.profile });
      return value;
    }
  }));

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
