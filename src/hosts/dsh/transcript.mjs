/**
 * DSH 会话 → 守卫可读的转录文件。
 *
 * 天工的审查与实机验证门禁读取 Antigravity 的转录（JSON 条目数组）。
 * DSH 版不再依赖 AG 目录，而是在天工自己的数据目录里，把宿主持久事件
 * 降维成同样形状的 JSONL，供共享判定函数只读使用。
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomic-fs.mjs';

const MAX_EVENTS = 600;
const MAX_FILE_BYTES = 512 * 1024;

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolArgsOf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 把会话事件折叠成守卫可读的条目序列。
 * @param {Array<{type: string, time: number, data: object}>} events
 */
export function buildTranscriptEntries(events) {
  const entries = [];
  let planner = null;
  let stepIndex = 0;
  for (const event of (events || []).slice(-MAX_EVENTS)) {
    if (!event || !event.type) continue;
    const data = event.data || {};
    if (event.type === 'turn/start') {
      stepIndex = 0;
      continue;
    }
    if (event.type === 'step/start') {
      stepIndex = Number(data.step) || stepIndex + 1;
      planner = null;
      continue;
    }
    if (event.type === 'user/message') {
      const content = textOf(data.content);
      if (content) entries.push({ type: 'USER_INPUT', step_index: stepIndex, content, time: event.time });
      continue;
    }
    if (event.type === 'assistant/message') {
      const content = textOf(data.message && data.message.content);
      planner = { type: 'PLANNER_RESPONSE', step_index: stepIndex, content, tool_calls: [], time: event.time };
      entries.push(planner);
      continue;
    }
    if (event.type === 'tool/call') {
      if (!planner) {
        planner = { type: 'PLANNER_RESPONSE', step_index: stepIndex, content: '', tool_calls: [], time: event.time };
        entries.push(planner);
      }
      planner.tool_calls.push({ name: String(data.name || ''), args: toolArgsOf(data.arguments), id: String(data.callId || '') });
      continue;
    }
    if (event.type === 'tool/result') {
      const message = data.message || {};
      const content = textOf(message.content);
      entries.push({
        type: 'GENERIC',
        step_index: stepIndex,
        content,
        ...(data.error ? { error: true } : {}),
        time: event.time
      });
    }
  }
  return entries;
}

function transcriptPathFor(runtime, sessionId) {
  return join(runtime.host.dataDir, 'transcripts', `${String(sessionId || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
}

/**
 * 写入（或复用）当前会话的转录文件。只在需要时调用，失败返回空串。
 * @returns {string} 可交给守卫判定的文件路径
 */
export function writeSessionTranscript(runtime, session) {
  try {
    if (!session || !session.id) return '';
    const dir = join(runtime.host.dataDir, 'transcripts');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = transcriptPathFor(runtime, session.id);
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : [];
    const entries = buildTranscriptEntries(events);
    const text = entries.map((entry) => JSON.stringify(entry)).join('\n');
    let size = 0;
    try {
      size = statSync(target).size;
    } catch {
      size = 0;
    }
    // 内容没变就不重写，避免每个工具调用都落盘。
    if (size > 0 && size === Buffer.byteLength(text, 'utf8')) return target;
    if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) return target;
    atomicWriteFileSync(target, text);
    return target;
  } catch (error) {
    runtime.logger.log('transcript/write-failed', { error: String(error && error.message ? error.message : error) });
    return '';
  }
}
