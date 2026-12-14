/**
 * DSH 兜底补记：用户明确要求「记一下」或纠正时，若本轮没有任何记忆写入工具调用，
 * 生成且只生成一次可核对的待审提案，交给记忆台批准。
 *
 * 复用共享的意图识别与提案构造（memory-intent.mjs），不复制判定逻辑；
 * 去重键与 AG 一致（会话 + 轮次键），因此同一条嘱咐不会反复进收件箱。
 */

import { buildIntentProposal, detectMemoryIntent, intentTurnKey, quoteForEvidence } from '../../core/memory-intent.mjs';
import { createInboxProposal } from '../../core/evolution-store.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { appendPendingSignal } from '../../core/friction-log.mjs';

const MEMORY_WRITE_TOOLS = new Set(['memory_save', 'memory_update', 'memory_forget']);
const MAX_QUOTE_CHARS = 400;

/**
 * 每会话的兜底补记状态：本轮是否已有写入、是否已生成提案。
 * 只在内存里跟踪，进程重启后按去重键再判断一次。
 */
export function createMemoryCapture(runtime, options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const state = new Map();

  function stateOf(sessionId) {
    let entry = state.get(sessionId);
    if (!entry) {
      entry = { intentText: '', turnKey: '', turn: 0, wrote: false, proposed: false };
      state.set(sessionId, entry);
    }
    return entry;
  }

  /** 记录一条用户输入，命中「记一下」类意图时开始跟踪本轮。 */
  function noteUserMessage(sessionId, text, turn) {
    const clean = String(text || '');
    const entry = stateOf(sessionId);
    entry.wrote = false;
    entry.proposed = false;
    entry.turn = Number(turn) || entry.turn;
    if (clean && detectMemoryIntent(clean)) {
      entry.intentText = clean;
      entry.turnKey = intentTurnKey(now(), entry.turn || 1);
    } else {
      entry.intentText = '';
      entry.turnKey = '';
    }
  }

  /** 记录本轮实际发生的记忆写入工具调用（有写入就不需要兜底）。 */
  function noteToolCall(sessionId, toolName) {
    if (!MEMORY_WRITE_TOOLS.has(String(toolName || ''))) return;
    const entry = state.get(sessionId);
    if (entry) entry.wrote = true;
  }

  /**
   * 收尾时判定是否需要生成提案。
   * @returns {{ created: boolean, reason: string, proposalId?: number }}
   */
  function finishTurn(sessionId, facts = {}) {
    const entry = state.get(sessionId);
    if (!entry || !entry.intentText) return { created: false, reason: 'no_intent' };
    if (entry.wrote) return { created: false, reason: 'already_written' };
    if (entry.proposed) return { created: false, reason: 'already_proposed' };
    entry.proposed = true;

    const workspaceRoot = String(facts.workspaceRoot || '');
    let hash = '';
    try {
      hash = workspaceRoot ? workspaceHash(workspaceRoot, { requireExists: false }) : '';
    } catch {
      hash = '';
    }
    try {
      const proposal = buildIntentProposal({
        conversationId: String(sessionId),
        workspaceHash: hash,
        workspaceRoot,
        ts: Number(facts.ts) || now(),
        turn: entry.turn || 1,
        quote: quoteForEvidence(entry.intentText, MAX_QUOTE_CHARS),
        contextSummary: String(facts.contextSummary || ''),
        writes: [],
        knownWorkspaces: []
      });
      if (!proposal) return { created: false, reason: 'build_failed' };
      const created = createInboxProposal(proposal, {
        dataDir: runtime.host.dataDir,
        skipIfLocked: true,
        now: Number(facts.ts) || now()
      });
      if (created?.deduplicated) return { created: false, reason: 'duplicate' };
      if (!created?.id) return { created: false, reason: created?.reason || 'rejected' };
      try {
        appendPendingSignal({
          type: 'memory_intent',
          signalType: 'memory_intent',
          conversationId: String(sessionId),
          workspaceHash: hash,
          target: 'memory_intent_fallback',
          fingerprint: String(created.id),
          payload: { proposalId: created.id, turn: entry.turn || 1 },
          ts: Number(facts.ts) || now()
        }, { dataDir: runtime.host.dataDir });
      } catch {
        // 证据线索写入失败不影响已生成的提案
      }
      runtime.logger.log('memory/capture-proposal', { sessionId: String(sessionId), proposalId: created.id });
      return { created: true, reason: 'created', proposalId: created.id };
    } catch (error) {
      runtime.logger.log('memory/capture-failed', { error: String(error && error.message ? error.message : error) });
      return { created: false, reason: 'failed' };
    }
  }

  function forget(sessionId) {
    state.delete(String(sessionId || ''));
  }

  return { noteUserMessage, noteToolCall, finishTurn, forget, state };
}
