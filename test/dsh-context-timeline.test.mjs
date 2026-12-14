/**
 * 天工 DSH 上下文时间线门禁（验收表 C04 的数据层与面板）
 *
 * 覆盖：
 * 1. 从合成的 `request/context` 与 `assistant/message` 事件折叠每个轮/步的用量点；
 * 2. 缺失字段一律 null（不用 0 冒充），窗口占比只按已知来源计算；
 * 3. 默认 120 点上限：超出保留最近的点、`truncated:true` 并给原因；
 * 4. `tokenMeter.contextPressure` 缺失、抛错、返回空对象与会话不在活会话表时的降级；
 * 5. 压缩事件 `compaction/summary` / `compaction/prune` 与缺失、未识别类型的降级；
 * 6. `summarizeTimeline` 的峰值占比、平均输出、压缩次数与最贵一步；
 * 7. `client/context-panel.js` 用与 `scripts/build-dsh.mjs` 相同的 esbuild 参数构建通过，
 *    产物无危险 DOM、无 emoji、只用宿主 React，并 materialize 出 `ContextPanel` 与按轮聚合；
 * 8. 两个源文件的编码、主题变量与「不直接 fetch」约束。
 *
 * 全部用合成事件与假宿主，不启动宿主、不读写真实会话与真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import {
  CONTEXT_TIMELINE_LIMITS,
  collectContextTimeline,
  summarizeTimeline
} from '../src/hosts/dsh/context-timeline.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');
const hostDir = join(rootDir, 'src', 'hosts', 'dsh');
const rootMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));

const DANGEROUS_DOM = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const EMOJI = /\p{Extended_Pictographic}/u;

/** 与 scripts/build-dsh.mjs 完全一致的客户端构建参数（只把 write 换成 false 以便直接读产物）。 */
const CLIENT_BUILD_OPTIONS = {
  bundle: true,
  platform: 'neutral',
  format: 'cjs',
  target: 'es2022',
  packages: 'bundle',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: { __TIANGONG_VERSION__: JSON.stringify(rootMeta.version) },
  write: false,
  charset: 'utf8',
  logLevel: 'silent'
};

function evt(type, seq, time, data = {}) {
  return { type, seq, time, data };
}

function assertCleanText(name, text) {
  assert.ok(!/\uFEFF/.test(text), `${name} 不应包含 UTF-8 BOM`);
  assert.ok(!EMOJI.test(text), `${name} 不应包含 emoji`);
}

/** 假宿主：readSession 返回合成快照，sessions / tokenMeter 按需注入。 */
function makeCtx(options = {}) {
  const events = Array.isArray(options.events) ? options.events : [];
  const sessionId = String(options.sessionId || 's1');
  const session = {
    id: sessionId,
    header: { id: sessionId },
    readEvents: async () => events,
    requestContext: () => options.requestContext
  };
  const query = options.query === undefined
    ? {
      async readSession(id) {
        if (options.readError) throw new Error(options.readError);
        if (String(id) !== sessionId) throw new Error(`missing session ${id}`);
        return { session: { id: sessionId, header: { id: sessionId } }, events };
      }
    }
    : options.query;
  return {
    get(name) {
      if (name === 'sessionQuery') return query;
      if (name === 'sessions') {
        return {
          get: (id) => (options.sessionLive !== false && String(id) === sessionId ? session : undefined)
        };
      }
      if (name === 'tokenMeter') return options.meter;
      return undefined;
    }
  };
}

function basicEvents() {
  return [
    evt('turn/start', 1, 1000, { turn: 1 }),
    evt('request/context', 2, 1010, { provider: 'deepseek', model: 'm1', contextWindow: 1000 }),
    evt('assistant/message', 3, 1020, {
      turn: 1,
      step: 1,
      message: { source: { provider: 'deepseek', model: 'm1' } },
      usage: { inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 100, outputTokens: 40, totalTokens: 1040 }
    }),
    evt('assistant/message', 4, 1120, {
      turn: 1,
      step: 2,
      message: { source: { model: 'm1' } },
      usage: { inputTokens: 200, outputTokens: 20 }
    }),
    evt('turn/start', 5, 2000, { turn: 2 }),
    evt('assistant/message', 6, 2010, {
      turn: 2,
      step: 1,
      message: { source: { provider: 'deepseek', model: 'm2' } },
      usage: { inputTokens: 50, outputTokens: 5 }
    })
  ];
}

/* ------------------------------ 折叠与缺失 ------------------------------ */

test('折叠：request/context 给窗口，assistant/message 给每步用量，累计逐点推进', async () => {
  const meter = {
    async contextPressure() {
      return { pressureTokens: 250, contextWindow: 1000 };
    }
  };
  const result = await collectContextTimeline(makeCtx({ events: basicEvents(), meter }), { sessionId: 's1' });

  assert.equal(result.supported, true);
  assert.equal(result.found, true);
  assert.equal(result.sessionId, 's1');
  assert.equal(result.contextWindow, 1000);
  assert.equal(result.limit, CONTEXT_TIMELINE_LIMITS.defaultLimit);
  assert.equal(result.totalPoints, 3);
  assert.equal(result.points.length, 3);
  assert.equal(result.truncated, false);

  const [first, second, third] = result.points;
  assert.equal(first.turn, 1);
  assert.equal(first.step, 1);
  assert.equal(first.model, 'm1');
  assert.equal(first.provider, 'deepseek');
  assert.equal(first.inputTokens, 100);
  assert.equal(first.cacheReadTokens, 800);
  assert.equal(first.cacheWriteTokens, 100);
  assert.equal(first.outputTokens, 40);
  assert.equal(first.totalTokens, 1040);
  assert.equal(first.contextTokens, 1000);
  assert.equal(first.contextTokensComplete, true);
  assert.equal(first.contextWindow, 1000);
  assert.equal(first.share, 1);
  assert.equal(first.cumulativeInputTokens, 100);
  assert.equal(first.cumulativeTokens, 1040);
  assert.equal(first.usageRecorded, true);

  // 缺失的缓存字段必须是 null，不能是 0；占用只按已知段求和并标「不完整」。
  assert.equal(second.cacheReadTokens, null);
  assert.equal(second.cacheWriteTokens, null);
  assert.equal(second.totalTokens, null);
  assert.equal(second.contextTokens, 200);
  assert.equal(second.contextTokensComplete, false);
  assert.equal(second.share, 0.2);
  assert.equal(second.cumulativeInputTokens, 300);
  assert.equal(second.cumulativeTokens, 1260);

  assert.equal(third.model, 'm2');
  assert.equal(third.share, 0.05);
  assert.equal(third.cumulativeInputTokens, 350);

  assert.equal(result.pressure.pressureTokens, 250);
  assert.equal(result.pressure.contextWindow, 1000);
  assert.equal(result.pressure.ratio, 0.25);
  assert.deepEqual(result.compactions, []);
  assert.ok(
    result.reasons.some((reason) => reason.includes('没有 compaction')),
    '没有压缩事件时应写原因'
  );
  assert.equal(result.scanned.events, 6);
  assert.equal(result.scanned.assistantMessages, 3);
  assert.equal(result.scanned.requestContexts, 1);
  assert.equal(result.scanned.compactionEvents, 0);
});

test('缺失字段：没有 usage、模型、时间与窗口时全部 null，不按 0 冒充', async () => {
  const events = [evt('assistant/message', 1, 0, { turn: 3, step: 1 })];
  const result = await collectContextTimeline(makeCtx({ events, sessionLive: false }), { sessionId: 's1' });

  assert.equal(result.found, true);
  assert.equal(result.contextWindow, null);
  assert.equal(result.pressure, null);
  assert.equal(result.points.length, 1);
  const point = result.points[0];
  assert.equal(point.turn, 3);
  assert.equal(point.step, 1);
  assert.equal(point.at, null);
  assert.equal(point.model, null);
  assert.equal(point.provider, null);
  assert.equal(point.inputTokens, null);
  assert.equal(point.cacheReadTokens, null);
  assert.equal(point.cacheWriteTokens, null);
  assert.equal(point.outputTokens, null);
  assert.equal(point.totalTokens, null);
  assert.equal(point.contextTokens, null);
  assert.equal(point.contextTokensComplete, false);
  assert.equal(point.contextWindow, null);
  assert.equal(point.share, null);
  assert.equal(point.cumulativeInputTokens, null);
  assert.equal(point.cumulativeTokens, null);
  assert.equal(point.usageRecorded, false);
  assert.ok(result.reasons.some((reason) => reason.includes('没有可用的 usage')));
  assert.ok(result.reasons.some((reason) => reason.includes('上下文窗口大小')));
  assert.ok(result.reasons.some((reason) => reason.includes('tokenMeter')));

  const summary = summarizeTimeline(result);
  assert.equal(summary.peakShare, null);
  assert.equal(summary.peakPoint, null);
  assert.equal(summary.averageOutput, null);
  assert.equal(summary.outputSamples, 0);
  assert.equal(summary.costliestStep, null);
});

/* ------------------------------ 截断 ------------------------------ */

test('长历史：默认最多 120 个点，超出保留最近的点并置 truncated', async () => {
  const events = [];
  for (let index = 0; index < 130; index += 1) {
    events.push(evt('assistant/message', index + 1, 1000 + index, {
      turn: index + 1,
      step: 1,
      message: { source: { model: 'm1' } },
      usage: { inputTokens: 100 + index, outputTokens: 1 }
    }));
  }
  const result = await collectContextTimeline(makeCtx({ events }), { sessionId: 's1' });

  assert.equal(result.totalPoints, 130);
  assert.equal(result.points.length, CONTEXT_TIMELINE_LIMITS.defaultLimit);
  assert.equal(result.points[0].turn, 11, '保留最近 120 个点，最早 10 个被省略');
  assert.equal(result.points[result.points.length - 1].turn, 130);
  assert.equal(result.truncated, true);
  assert.ok(result.reasons.some((reason) => reason.includes('上限 120')));

  const small = await collectContextTimeline(makeCtx({ events }), { sessionId: 's1', limit: 5 });
  assert.equal(small.limit, 5);
  assert.equal(small.points.length, 5);
  assert.equal(small.points[0].turn, 126);
  assert.equal(small.points[4].turn, 130);
  assert.equal(small.truncated, true);
  assert.ok(small.reasons.some((reason) => reason.includes('上限 5')));
});

/* ------------------------------ 压力降级 ------------------------------ */

test('压力降级：无服务、抛错、空对象、会话不在活表时 pressure 为 null 且写明原因', async () => {
  const events = [evt('request/context', 1, 1000, { contextWindow: 1000 })];

  const noService = await collectContextTimeline(makeCtx({ events, meter: undefined }), { sessionId: 's1' });
  assert.equal(noService.pressure, null);
  assert.ok(noService.reasons.some((reason) => reason.includes('没有 tokenMeter')));

  const throwing = await collectContextTimeline(makeCtx({
    events,
    meter: {
      contextPressure() {
        throw new Error('meter exploded');
      }
    }
  }), { sessionId: 's1' });
  assert.equal(throwing.pressure, null);
  assert.ok(throwing.reasons.some((reason) => reason.includes('调用失败') && reason.includes('meter exploded')));

  const empty = await collectContextTimeline(makeCtx({ events, meter: { contextPressure: () => ({}) } }), {
    sessionId: 's1'
  });
  assert.equal(empty.pressure, null);
  assert.ok(empty.reasons.some((reason) => reason.includes('没有给出压力或窗口字段')));

  const archived = await collectContextTimeline(makeCtx({
    events,
    sessionLive: false,
    meter: { contextPressure: () => ({ pressureTokens: 1, contextWindow: 1000 }) }
  }), { sessionId: 's1' });
  assert.equal(archived.pressure, null);
  assert.ok(archived.reasons.some((reason) => reason.includes('活会话')));
});

test('压力部分可用：只有窗口时保留对象但 ratio 为 null，不用假分母', async () => {
  const events = [evt('assistant/message', 1, 1000, { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 1 } })];
  const result = await collectContextTimeline(makeCtx({
    events,
    meter: { contextPressure: () => ({ contextWindow: 2000 }) }
  }), { sessionId: 's1' });
  assert.equal(result.contextWindow, 2000);
  assert.equal(result.points[0].share, 0.005, '没有 request/context 时用唯一窗口算占比');
  assert.equal(result.pressure.contextWindow, 2000);
  assert.equal(result.pressure.pressureTokens, null);
  assert.equal(result.pressure.ratio, null);
});

/* ------------------------------ 压缩事件 ------------------------------ */

test('压缩事件：summary / prune 带枚举、移除量与编号；start/end 只是事务标记', async () => {
  const events = [
    evt('compaction/start', 1, 500, { compactionId: 'c1' }),
    evt('compaction/summary', 2, 510, {
      compactionId: 'c1',
      shadowedSeqs: [3, 4, 5],
      shadowedTokenCount: 900
    }),
    evt('compaction/end', 3, 520, { compactionId: 'c1' }),
    evt('compaction/prune', 4, 600, { shadowedSeqs: [6], shadowedTokenCount: 70 }),
    evt('compaction/summary', 5, 700, { shadowedSeqs: [7] })
  ];
  const result = await collectContextTimeline(makeCtx({ events }), { sessionId: 's1' });

  assert.equal(result.compactions.length, 3);
  const [summary, prune, partial] = result.compactions;
  assert.equal(summary.kind, 'summary');
  assert.equal(summary.compactionId, 'c1');
  assert.equal(summary.shadowedCount, 3);
  assert.equal(summary.shadowedTokens, 900);
  assert.equal(summary.at, 510);
  assert.equal(prune.kind, 'prune');
  assert.equal(prune.compactionId, null);
  assert.equal(prune.shadowedCount, 1);
  assert.equal(prune.shadowedTokens, 70);
  assert.equal(partial.compactionId, null);
  assert.equal(partial.shadowedCount, 1);
  assert.equal(partial.shadowedTokens, null);
  assert.equal(partial.turn, null);
  assert.equal(partial.step, null);
  assert.equal(result.scanned.compactionEvents, 5);

  const aggregate = summarizeTimeline(result);
  assert.equal(aggregate.compactionCount, 2, '压缩次数是 summary 的条数，不含 prune');
  assert.equal(aggregate.pruneCount, 1);
  assert.equal(aggregate.compactionEvents, 3);
});

test('压缩缺失降级：没有压缩事件或出现未识别类型时返回空数组并写原因', async () => {
  const none = await collectContextTimeline(makeCtx({
    events: [evt('assistant/message', 1, 1000, { turn: 1, step: 1, usage: { inputTokens: 1, outputTokens: 1 } })]
  }), { sessionId: 's1' });
  assert.deepEqual(none.compactions, []);
  assert.ok(none.reasons.some((reason) => reason.includes('没有 compaction')));

  const unknown = await collectContextTimeline(makeCtx({
    events: [evt('compaction/rewrite', 1, 1000, { shadowedSeqs: [1] })]
  }), { sessionId: 's1' });
  assert.deepEqual(unknown.compactions, []);
  assert.deepEqual(unknown.scanned.unknownCompactionTypes, ['compaction/rewrite']);
  assert.ok(unknown.reasons.some((reason) => reason.includes('未识别') && reason.includes('compaction/rewrite')));
});

/* ------------------------------ 汇总 ------------------------------ */

test('汇总：峰值占比、平均输出、压缩次数与最贵一步都按已知值计算', async () => {
  const events = [
    evt('request/context', 1, 1000, { contextWindow: 1000 }),
    evt('assistant/message', 2, 1010, {
      turn: 1, step: 1, message: { source: { model: 'm1' } }, usage: { inputTokens: 100, outputTokens: 10 }
    }),
    evt('assistant/message', 3, 1020, {
      turn: 1, step: 2, message: { source: { model: 'm1' } }, usage: { inputTokens: 750, outputTokens: 20 }
    }),
    evt('assistant/message', 4, 1030, {
      turn: 2, step: 1, message: { source: { model: 'm2' } }, usage: { inputTokens: 300 }
    })
  ];
  const timeline = await collectContextTimeline(makeCtx({ events }), { sessionId: 's1' });
  const summary = summarizeTimeline(timeline);

  assert.equal(summary.peakShare, 0.75);
  assert.equal(summary.peakPoint.turn, 1);
  assert.equal(summary.peakPoint.step, 2);
  assert.equal(summary.peakPoint.model, 'm1');
  assert.equal(summary.averageOutput, 15);
  assert.equal(summary.outputSamples, 2);
  assert.equal(summary.compactionCount, 0);
  assert.equal(summary.costliestStep.turn, 1);
  assert.equal(summary.costliestStep.step, 2);
  assert.equal(summary.costliestStep.inputTokens, 750);

  const empty = summarizeTimeline(null);
  assert.equal(empty.peakShare, null);
  assert.equal(empty.averageOutput, null);
  assert.equal(empty.compactionCount, 0);
  assert.equal(empty.costliestStep, null);
});

/* ------------------------------ 不支持与读不到 ------------------------------ */

test('不支持与读不到：缺编号、无 sessionQuery、读取失败与活跃会话回退', async () => {
  const missingId = await collectContextTimeline(makeCtx({}), {});
  assert.equal(missingId.supported, false);
  assert.deepEqual(missingId.reasons, ['缺少会话编号']);

  const noService = await collectContextTimeline(makeCtx({ query: null }), { sessionId: 's1' });
  assert.equal(noService.supported, false);
  assert.match(noService.reasons[0], /sessionQuery/);

  const broken = await collectContextTimeline(makeCtx({
    events: [],
    readError: 'corrupt',
    sessionLive: false
  }), { sessionId: 's1' });
  assert.equal(broken.supported, true);
  assert.equal(broken.found, false);
  assert.deepEqual(broken.points, []);
  assert.ok(broken.reasons[0].includes('读取不到'));

  // readSession 拿不到事件时回退到活跃会话的 readEvents。
  const fallback = await collectContextTimeline(makeCtx({
    events: [evt('assistant/message', 1, 1000, { turn: 1, step: 1, usage: { inputTokens: 9, outputTokens: 1 } })],
    query: { async readSession() { return { session: { id: 's1' }, events: undefined }; } }
  }), { sessionId: 's1' });
  assert.equal(fallback.found, true);
  assert.equal(fallback.points.length, 1);
});

/* ------------------------------ 客户端面板 ------------------------------ */

async function buildPanel(minify) {
  const result = await esbuild.build({
    ...CLIENT_BUILD_OPTIONS,
    entryPoints: [join(clientDir, 'context-panel.js')],
    minify
  });
  assert.equal(result.errors.length, 0, `面板构建失败：${result.errors.map((error) => error.text).join('; ')}`);
  return result.outputFiles[0].text;
}

/** 按宿主模块表约定物化产物：只给 `require`，导出经 `module.exports` 交付。 */
function materialize(body, requireShim) {
  const factory = new Function(
    'require',
    `var module = { exports: {} };\nvar exports = module.exports;\n${body}\n;return module.exports;`
  );
  return factory(requireShim);
}

function fakeReact() {
  return {
    default: { createElement() { return null; } },
    createElement() { return null; },
    useState() { return [null, () => {}]; },
    useEffect() {},
    useCallback(fn) { return fn; }
  };
}

test('客户端面板：用与 build-dsh 相同的 esbuild 参数构建通过，且无危险 DOM 与 emoji', async () => {
  const unminified = await buildPanel(false);
  assertCleanText('未压缩面板产物', unminified);
  assert.ok(!DANGEROUS_DOM.test(unminified), '面板产物不应包含 innerHTML/outerHTML/insertAdjacentHTML');
  assert.match(unminified, /\bContextPanel\b/, '产物必须包含 ContextPanel 组件');
  assert.match(unminified, /context\.timeline/, '产物必须调用 context.timeline 操作');
  assert.match(unminified, /require\("react"\)/, '产物应从宿主模块表引用 react');
  assert.ok(!/require\("react-dom"\)/.test(unminified), '产物不应打包 react-dom');

  const minified = await buildPanel(true);
  assertCleanText('压缩面板产物', minified);
  assert.ok(!DANGEROUS_DOM.test(minified), '压缩产物不应包含危险 DOM API');
  assert.ok(!/require\("react-dom"\)/.test(minified));

  const exported = materialize(minified, (specifier) => {
    assert.equal(specifier, 'react', `面板只应 require 宿主提供的 react，实际为 ${specifier}`);
    return fakeReact();
  });
  assert.equal(typeof exported.ContextPanel, 'function');
  assert.equal(typeof exported.groupPointsByTurn, 'function');

  const turns = exported.groupPointsByTurn([
    { turn: 1, step: 1, at: 100, model: 'm1', inputTokens: 10, outputTokens: 2, contextTokens: 100, share: 0.1, usageRecorded: true },
    { turn: 1, step: 2, at: 200, model: 'm1', inputTokens: null, outputTokens: null, contextTokens: 120, share: 0.12, usageRecorded: false },
    { turn: null, step: 1, at: 300, inputTokens: 5, outputTokens: 1, contextTokens: null, share: null, usageRecorded: true }
  ]);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].turn, 1);
  assert.equal(turns[0].steps, 2);
  assert.equal(turns[0].inputTokens, 10, '按轮只合计已知值');
  assert.equal(turns[0].outputTokens, 2);
  assert.equal(turns[0].contextTokens, 120, '按轮取峰值占用，不把逐步累计相加');
  assert.equal(turns[0].peakShare, 0.12);
  assert.equal(turns[0].missingUsageSteps, 1);
  assert.deepEqual(turns[0].models, ['m1']);
  assert.equal(turns[1].turn, null, '未知轮次排在最后');
  assert.equal(turns[1].inputTokens, 5);
  assert.equal(turns[1].peakShare, null);
});

test('客户端面板源码：复用 api.js、只用 --dsw-alias-* 主题变量、无危险 API 与 emoji', () => {
  const panelSource = readFileSync(join(clientDir, 'context-panel.js'), 'utf8');
  assertCleanText('src/hosts/dsh/client/context-panel.js', panelSource);
  assert.ok(!DANGEROUS_DOM.test(panelSource.replace(/\/\*[\s\S]*?\*\//g, '')), '面板代码不应使用危险 DOM API');
  assert.ok(!/\bfetch\s*\(/.test(panelSource), '面板不应直接调用 fetch，应复用 api.js');
  assert.match(panelSource, /from '\.\/api\.js'/, '面板必须从 ./api.js 引入共享封装');
  assert.match(panelSource, /export function ContextPanel/, '面板必须导出 ContextPanel');
  assert.match(panelSource, /export function groupPointsByTurn/, '面板必须导出按轮聚合');
  const styleFragments = panelSource.match(/var\(--[a-z0-9-]+\)/g) || [];
  for (const fragment of styleFragments) {
    assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `面板引用了非主题变量 ${fragment}`);
  }
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(panelSource), '面板不应写死十六进制颜色');
  assert.ok(!/\brgba?\(/.test(panelSource), '面板不应写死 rgb/rgba 颜色');

  const hostSource = readFileSync(join(hostDir, 'context-timeline.mjs'), 'utf8');
  assertCleanText('src/hosts/dsh/context-timeline.mjs', hostSource);
  assert.match(hostSource, /export async function collectContextTimeline/);
  assert.match(hostSource, /export function summarizeTimeline/);
  assert.match(hostSource, /CONTEXT_TIMELINE_LIMITS/);
  assert.ok(!/\bfetch\s*\(/.test(hostSource), '宿主数据层不应直接 fetch');
});
