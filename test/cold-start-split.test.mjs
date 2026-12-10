import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { readEvents } from '../src/core/events.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createColdStartEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-cold-split-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      source text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  sumDb.close();

  return {
    root,
    dataDir,
    appDataDir,
    quotaSamplesPath: join(dataDir, 'quota-samples.json'),
    addSummary(convId, { agentName = '', parentId = '', source = '', killed = 0, status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        convId, agentName, parentId, killed, status, source, '2026-12-10 12:00:00'
      );
      db.close();
    },
    setConvGen(convId, { modelName, ctxTokens, lastRequestMs }) {
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
      db.exec('DELETE FROM gen_metadata; DELETE FROM steps;');
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        1,
        buildGenMetadataBlob({ modelName, inputTokens: 10000, cacheReadTokens: Math.max(0, ctxTokens - 10000), stepIndex: 5 })
      );
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(5, buildStepMetadataBlob(lastRequestMs));
      db.close();
    },
    setByokActive(active = true) {
      writeFileSync(join(dataDir, 'quota-samples.json'), JSON.stringify({
        byok: { active, mode: 'api_key', updatedAt: Date.now() },
        samples: []
      }), 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('A3 冷启动分治: 切模型默认 terminate、仅闲置默认 warn、同闲置区间二次不重复、合并按需注入与文案校验', () => {
  const env = createColdStartEnv();
  const now = 1_798_500_000_000;
  try {
    // 1. 仅闲置（同模型 200K ctx，闲置 90m > 60m）默认 warn：不终止、合并后续按需注入、文案含估算与交接建议
    const idleLastReq = now - 90 * 60_000;
    env.setConvGen('c-idle-warn', {
      modelName: 'Gemini 4 Neon (XHigh)',
      ctxTokens: 200000,
      lastRequestMs: idleLastReq
    });
    const warnRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-idle-warn',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '帮我优化弹窗和表格交互'
    }, { ...env, now });

    assert.equal(warnRes.terminationBehavior, undefined, '默认仅闲置不得 terminate');
    assert.equal(warnRes.injectSteps?.length, 2, '冷启动 warn 与后续 UI Craft 按需注入必须合并输出，不可丢弃后续注入');
    const warnMsg = warnRes.injectSteps[0].systemMessage.systemMessage;
    assert.equal('metadata' in warnRes.injectSteps[0].systemMessage, false);
    assert.match(warnMsg, /200K/);
    assert.match(warnMsg, /闲置 90 分钟/);
    assert.match(warnMsg, /\$\d+\.\d{2}/);
    assert.match(warnMsg, /较热缓存单次多花约 \$\d+\.\d{2}/);
    assert.match(warnMsg, /\.claude\/execution-board\.md/);
    assert.match(warnRes.injectSteps[1].systemMessage.systemMessage, /UI Craft 唤醒/);

    const warnEvents = readEvents({ dataDir: env.dataDir, rule: 'cold_start_idle_warn' });
    assert.equal(warnEvents.length, 1);
    assert.equal(warnEvents[0].action, 'warn');
    assert.equal(warnEvents[0].conversationId, 'c-idle-warn');

    // 2. 同闲置区间（相同 lastRequestMs）二次 invocationNum === 0 不重复 warn，也不再写审计事件
    const warnAgain = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-idle-warn',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续查一下日志'
    }, { ...env, now: now + 5000 });
    assert.deepEqual(warnAgain, {});
    assert.equal(readEvents({ dataDir: env.dataDir, rule: 'cold_start_idle_warn' }).length, 1);

    // 进入新的闲置区间（lastRequestMs 变化）后再次 warn 1 次
    env.setConvGen('c-idle-warn', {
      modelName: 'Gemini 4 Neon (XHigh)',
      ctxTokens: 210000,
      lastRequestMs: now - 75 * 60_000 + 10_000
    });
    const warnNewInterval = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-idle-warn',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续查一下日志'
    }, { ...env, now: now + 20_000 });
    assert.equal(warnNewInterval.injectSteps?.length, 1);
    assert.match(warnNewInterval.injectSteps[0].systemMessage.systemMessage, /210K/);
    assert.equal(readEvents({ dataDir: env.dataDir, rule: 'cold_start_idle_warn' }).length, 2);

    // 3. 切模型冷启动默认 terminate，且同时满足“切模型 + 闲置”时按模型切换动作执行
    env.setConvGen('c-model-term', {
      modelName: 'Gemini 4 Hydrogen (High)',
      ctxTokens: 180000,
      lastRequestMs: now - 95 * 60_000
    });
    saveSettings({
      modules: { quotaGuard: { cacheProtection: { coldStartIdleAction: 'off', coldStartModelSwitchAction: 'terminate' } } }
    }, { dataDir: env.dataDir });

    const modelTermRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-model-term',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(modelTermRes.terminationBehavior, 'terminate');
    assert.match(modelTermRes.injectSteps[0].errorMessage.userMessage, /180K/);
    assert.match(modelTermRes.injectSteps[0].errorMessage.userMessage, /模型变更/);
    assert.match(modelTermRes.injectSteps[0].errorMessage.userMessage, /#force/);

    const switchEvents = readEvents({ dataDir: env.dataDir, rule: 'cold_start_model_switch' });
    assert.equal(switchEvents.length, 1);
    assert.equal(switchEvents[0].action, 'terminate');
    assert.ok(switchEvents[0].estimatedSavedUsd > 0);
  } finally {
    env.cleanup();
  }
});

test('A3 冷启动分治: coldStartIdleAction=terminate/off、coldStartModelSwitchAction=warn、#force 与子会话/自动化/BYOK 逻辑', () => {
  const env = createColdStartEnv();
  const now = 1_798_600_000_000;
  try {
    // 1. coldStartIdleAction = 'terminate' -> 硬熔断 + cold_start_idle_terminate
    saveSettings({
      modules: { quotaGuard: { cacheProtection: { coldStartIdleAction: 'terminate' } } }
    }, { dataDir: env.dataDir });
    env.setConvGen('c-idle-term', {
      modelName: 'Gemini 4 Neon (XHigh)',
      ctxTokens: 180000,
      lastRequestMs: now - 90 * 60_000
    });
    const idleTermRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-idle-term',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(idleTermRes.terminationBehavior, 'terminate');
    const idleTermEv = readEvents({ dataDir: env.dataDir, rule: 'cold_start_idle_terminate' });
    assert.equal(idleTermEv.length, 1);
    assert.equal(idleTermEv[0].action, 'terminate');

    // #force 逃生口放行
    const forced = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-idle-term',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '确认继续 #force'
    }, { ...env, now });
    assert.deepEqual(forced, {});

    // 2. coldStartIdleAction = 'off' -> 不注入不终止，仅记 cold_start_disabled + allow
    saveSettings({
      modules: { quotaGuard: { cacheProtection: { coldStartIdleAction: 'off' } } }
    }, { dataDir: env.dataDir });
    env.setConvGen('c-idle-off', {
      modelName: 'Gemini 4 Neon (XHigh)',
      ctxTokens: 180000,
      lastRequestMs: now - 90 * 60_000
    });
    const idleOffRes = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-idle-off',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续查一下后台日志'
    }, { ...env, now });
    assert.deepEqual(idleOffRes, {});
    const offEv = readEvents({ dataDir: env.dataDir, rule: 'cold_start_disabled' });
    assert.equal(offEv.length, 1);
    assert.equal(offEv[0].action, 'allow');

    // 3. coldStartModelSwitchAction = 'warn' -> 不终止、使用 coldModelWarn 去重键
    saveSettings({
      modules: { quotaGuard: { cacheProtection: { coldStartModelSwitchAction: 'warn', coldStartIdleAction: 'warn' } } }
    }, { dataDir: env.dataDir });
    env.setConvGen('c-model-warn', {
      modelName: 'Gemini 4 Hydrogen (High)',
      ctxTokens: 180000,
      lastRequestMs: now - 5 * 60_000
    });
    const modelWarn1 = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-model-warn',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(modelWarn1.terminationBehavior, undefined);
    assert.equal(modelWarn1.injectSteps?.length, 1);
    assert.match(modelWarn1.injectSteps[0].systemMessage.systemMessage, /模型变更/);
    assert.match(modelWarn1.injectSteps[0].systemMessage.systemMessage, /\.claude\/execution-board\.md/);
    const modelWarnEv = readEvents({ dataDir: env.dataDir, rule: 'cold_start_model_switch', action: 'warn' });
    assert.equal(modelWarnEv.length, 1);

    // 同 lastRequestMs + 同目标模型去重；换另一个目标模型允许再次 warn
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-model-warn',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now: now + 1000 }), {});

    const modelWarnOther = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-model-warn',
      invocationNum: 0,
      modelName: 'gemini-4-carbon-high',
      lastUserInput: '继续'
    }, { ...env, now: now + 2000 });
    assert.equal(modelWarnOther.injectSteps?.length, 1);

    // 4. 子会话豁免、自动化豁免、BYOK 不豁免规则 8
    env.addSummary('c-child-worker', { agentName: 'l2-worker', parentId: 'c-parent' });
    env.setConvGen('c-child-worker', {
      modelName: 'Gemini 4 Hydrogen (High)',
      ctxTokens: 200000,
      lastRequestMs: now - 90 * 60_000
    });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-child-worker',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now }), {}, '子会话必须豁免冷启动熔断/提醒');

    env.addSummary('c-auto-job', { source: 'automation' });
    env.setConvGen('c-auto-job', {
      modelName: 'Gemini 4 Hydrogen (High)',
      ctxTokens: 200000,
      lastRequestMs: now - 90 * 60_000
    });
    assert.deepEqual(dispatchHookEvent('PreInvocation', {
      conversationId: 'c-auto-job',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '每日巡检'
    }, { ...env, now }), {}, '定时自动化会话必须豁免冷启动');

    // BYOK 生效时规则 8 仍按配置照常生效（切模型 warn / idle warn 不受 BYOK 豁免）
    env.setByokActive(true);
    env.setConvGen('c-byok-cold', {
      modelName: 'Gemini 4 Neon (XHigh)',
      ctxTokens: 190000,
      lastRequestMs: now - 90 * 60_000
    });
    const byokWarn = dispatchHookEvent('PreInvocation', {
      conversationId: 'c-byok-cold',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续'
    }, { ...env, now });
    assert.equal(byokWarn.injectSteps?.length, 1, 'BYOK 仍保留规则 8 冷启动提醒');
  } finally {
    env.cleanup();
  }
});
