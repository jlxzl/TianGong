/**
 * 原子消息工具：构造模型可见的注入消息、从候选消息里取任务文本。
 *
 * DSH 的消息只需 `id` / `role` / `content` / `source`；这里集中一份实现，
 * 供守卫总线与后续任何注入路径共用，避免出现第二份消息构造。
 */

import { randomUUID } from 'node:crypto';

/** 构造一条模型可见的注入消息（系统提示来源，区别于用户输入）。 */
export function buildContextMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text || '') }],
    source: { kind: 'system-prompt' }
  };
}

/** 从首批候选消息里取任务文本（子会话用来筛相关记忆）。 */
export function taskTextOf(messages) {
  const parts = [];
  for (const message of messages || []) {
    if (!message || message.role !== 'user') continue;
    for (const block of message.content || []) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    if (parts.length) break;
  }
  return parts.join('\n').trim();
}
