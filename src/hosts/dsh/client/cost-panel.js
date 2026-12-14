/**
 * 费用与缓存卡片（设置页「天工」内）。
 *
 * 数据来源（均已核实的控制台操作，见 src/hosts/dsh/console-ops.mjs）：
 * - `insights.cost`：复用 `insights.overview` 的采样，叠加按模型费用、未定价模型与币种；
 *   宿主没有价格快照时 `priced:false` 并给出 reason，绝不按 0 计价。
 * - `insights.cache`：只按日汇总三段输入侧 token 的命中率事实与「突降」推断。
 *
 * 展示口径：
 * - 金额只在 `priced === true` 时出现；未定价 / 不可用一律显示宿主给的原因，不用 0 冒充；
 * - 多币种按币种分列，不跨币种相加；
 * - 缓存卡片把「事实」与「推断」分成两块显示，推断条目标出「推断」字样。
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActionButton, Card, Field, Notice, formatAmount, formatDateTime, formatNumber, formatRatio, styles, tryConsole
} from './api.js';

const INITIAL = { loading: true, cost: null, cache: null, costError: null, cacheError: null, sampledAt: 0 };

/** 一行币种金额：输入 / 缓存读 / 缓存写 / 输出 / 合计。 */
function moneyRow(bucket) {
  return React.createElement('tr', { key: bucket.currency },
    React.createElement('td', { style: styles.td }, bucket.currency || '（未标币种）'),
    React.createElement('td', { style: styles.td }, formatAmount(bucket.input)),
    React.createElement('td', { style: styles.td }, formatAmount(bucket.cacheRead)),
    React.createElement('td', { style: styles.td }, formatAmount(bucket.cacheWrite)),
    React.createElement('td', { style: styles.td }, formatAmount(bucket.output)),
    React.createElement('td', { style: { ...styles.td, fontWeight: 600 } }, formatAmount(bucket.total)));
}

/** 金额表：多币种分行，单币种也走同一张表，避免两套排版。 */
function MoneyTable(props) {
  const buckets = Array.isArray(props.buckets) ? props.buckets.filter((bucket) => bucket && bucket.currency) : [];
  if (buckets.length === 0) return React.createElement(Notice, { tone: 'hint' }, props.emptyText || '没有可计价的分项。');
  return React.createElement('table', { style: styles.table },
    React.createElement('thead', null, React.createElement('tr', null,
      React.createElement('th', { style: styles.th }, '币种'),
      React.createElement('th', { style: styles.th }, '输入'),
      React.createElement('th', { style: styles.th }, '缓存读'),
      React.createElement('th', { style: styles.th }, '缓存写'),
      React.createElement('th', { style: styles.th }, '输出'),
      React.createElement('th', { style: styles.th }, '合计'))),
    React.createElement('tbody', null, buckets.map(moneyRow)));
}

/** 费用卡片主体：不可用、未定价、已定价三种形态互斥展示。 */
function CostCard(props) {
  const data = props.data;
  if (!data) {
    return React.createElement(Card, { title: '费用（估算）' },
      React.createElement(Notice, { tone: 'hint' }, props.error ? '费用数据读取失败，原因见上方。' : '正在采样会话用量…'));
  }
  if (data.supported !== true) {
    return React.createElement(Card, { title: '费用（估算）' },
      React.createElement(Notice, { tone: 'error' },
        `当前宿主没有提供会话查询服务，费用不可知：${data.reason || '宿主未说明原因'}`));
  }

  const pricing = data.pricing || {};
  const snapshotLine = `价格快照 ${pricing.available ? `已加载（${pricing.file || 'pricing-snapshot.json'}，${formatNumber(pricing.entries)} 条费率）` : '未加载'}`;
  const snapshotTime = pricing.updatedAt ? `，更新于 ${pricing.updatedAt}` : '';

  if (data.priced !== true) {
    const unpriced = Array.isArray(data.unpricedModels) ? data.unpricedModels : [];
    const reason = data.reason || (data.cost && data.cost.reason) || '宿主没有给出原因';
    return React.createElement(Card, { title: '费用（估算）' },
      React.createElement(Notice, { tone: 'warn' }, `费用不可用：${reason}。这里不显示金额，也不把缺价当成 0。`),
      React.createElement(Field, { label: '价格快照', value: `${snapshotLine}${snapshotTime}` }),
      unpriced.length > 0
        ? React.createElement(Field, { label: '未定价模型', value: unpriced.join('、') })
        : React.createElement(Field, { label: '未定价模型', value: '', empty: '（没有未定价模型，或本轮没有模型用量）' }),
      React.createElement(Notice, { tone: 'hint' },
        `在宿主数据目录放置 ${pricing.file || 'pricing-snapshot.json'} 后即可按模型计价；未声明的单价不会被猜成 0。`));
  }

  const cost = data.cost || {};
  const buckets = Array.isArray(cost.byCurrency) ? cost.byCurrency : [];
  const currencies = Array.isArray(cost.currencies) ? cost.currencies : (Array.isArray(data.currencies) ? data.currencies : []);
  const unpriced = Array.isArray(data.unpricedModels) ? data.unpricedModels : [];
  const models = Array.isArray(cost.models) ? cost.models.slice(0, 6) : [];
  const range = data.range || (data.overview && data.overview.range) || {};

  return React.createElement(Card, { title: `费用（估算，最近 ${formatNumber(range.days || 14)} 天）` },
    currencies.length > 1
      ? React.createElement(Notice, { tone: 'warn' }, `本次采样涉及 ${currencies.join('、')} 共 ${currencies.length} 种币种，按币种分列，不相加。`)
      : null,
    React.createElement(MoneyTable, { buckets, emptyText: '没有可计价的分项。' }),
    unpriced.length > 0
      ? React.createElement(Notice, { tone: 'warn' }, `未定价模型不计入金额：${unpriced.join('、')}。这些模型的用量仍计入 token 统计。`)
      : null,
    models.length > 0
      ? React.createElement('div', null,
        React.createElement('div', { style: styles.subTitle }, '按模型'),
        React.createElement('table', { style: styles.table },
          React.createElement('thead', null, React.createElement('tr', null,
            React.createElement('th', { style: styles.th }, '模型'),
            React.createElement('th', { style: styles.th }, '输入 tokens'),
            React.createElement('th', { style: styles.th }, '输出 tokens'),
            React.createElement('th', { style: styles.th }, '费用'))),
          React.createElement('tbody', null, models.map((item) => React.createElement('tr', { key: item.model },
            React.createElement('td', { style: styles.td }, item.provider ? `${item.model}（${item.provider}）` : item.model),
            React.createElement('td', { style: styles.td }, formatNumber(item.usage && item.usage.inputTokens)),
            React.createElement('td', { style: styles.td }, formatNumber(item.usage && item.usage.outputTokens)),
            React.createElement('td', { style: styles.td },
              item.priced === true && item.total
                ? `${formatAmount(item.total.total)} ${item.total.currency}`
                : (item.reason || '未定价')))))))
      : React.createElement(Notice, { tone: 'hint' }, '总览没有按模型的用量明细，无法逐模型计价。'),
    React.createElement(Field, { label: '价格快照', value: `${snapshotLine}${snapshotTime}` }),
    React.createElement(Field, { label: '采样时间', value: formatDateTime(data.collectedAt), empty: '不可知' }),
    React.createElement(Notice, { tone: 'hint' },
      '金额是按本地费率快照估算的用量费用，不是账单金额；宿主只按四段 token（输入未命中、缓存读、缓存写、输出）计算。'));
}

/** 最近七天的命中率走势；delta 只在两天都有用量时才有值。 */
function CacheDays(props) {
  const days = Array.isArray(props.days) ? props.days.filter((day) => day && day.active).slice(-7) : [];
  if (days.length === 0) return React.createElement(Notice, { tone: 'hint' }, '最近没有可比较的用量日。');
  return React.createElement('table', { style: styles.table },
    React.createElement('thead', null, React.createElement('tr', null,
      React.createElement('th', { style: styles.th }, '日期'),
      React.createElement('th', { style: styles.th }, '命中率'),
      React.createElement('th', { style: styles.th }, '变化'),
      React.createElement('th', { style: styles.th }, '缓存读 tokens'),
      React.createElement('th', { style: styles.th }, '输入未命中 tokens'))),
    React.createElement('tbody', null, days.map((day) => React.createElement('tr', { key: day.date },
      React.createElement('td', { style: styles.td }, day.date),
      React.createElement('td', { style: styles.td }, formatRatio(day.hitRatio) || '0%'),
      React.createElement('td', { style: styles.td },
        day.delta === null || day.delta === undefined ? '无可比数据' : `${day.delta >= 0 ? '+' : ''}${formatRatio(day.delta)}`),
      React.createElement('td', { style: styles.td }, formatNumber(day.cacheReadTokens)),
      React.createElement('td', { style: styles.td }, formatNumber(day.inputTokens))))));
}

/** 缓存卡片：事实（命中率、按日、突降）与推断（可能原因）分开。 */
function CacheCard(props) {
  const data = props.data;
  if (!data) {
    return React.createElement(Card, { title: '缓存' },
      React.createElement(Notice, { tone: 'hint' }, props.error ? '缓存数据读取失败，原因见上方。' : '正在采样缓存数据…'));
  }
  if (data.supported !== true) {
    return React.createElement(Card, { title: '缓存' },
      React.createElement(Notice, { tone: 'error' },
        `当前宿主没有提供会话查询服务，缓存命中率不可知：${data.reason || '宿主未说明原因'}`));
  }
  const cache = data.cache || {};
  const totals = cache.totals || {};
  const drops = Array.isArray(cache.drops) ? cache.drops : [];
  const inference = cache.inference || {};
  const causes = Array.isArray(inference.items) ? inference.items : [];

  return React.createElement(Card, { title: '缓存' },
    React.createElement(Field, { label: '命中率', value: formatRatio(cache.hitRatio), empty: '本机用量为 0，命中率不可知' }),
    React.createElement(Field, { label: '输入未命中', value: `${formatNumber(totals.inputTokens)} tokens` }),
    React.createElement(Field, { label: '缓存读 / 写', value: `${formatNumber(totals.cacheReadTokens)} / ${formatNumber(totals.cacheWriteTokens)} tokens` }),
    React.createElement('div', { style: styles.subTitle }, '按日事实'),
    React.createElement(CacheDays, { days: cache.byDay }),
    React.createElement('div', { style: styles.subTitle }, '突降记录（事实）'),
    drops.length === 0
      ? React.createElement(Notice, { tone: 'hint' }, '没有满足「相对下降超过 30% 且丢失缓存读超过 1000」的突降。')
      : React.createElement('ul', { style: styles.list }, drops.map((drop) => React.createElement('li', { key: drop.date, style: styles.itemBox },
        React.createElement('div', { style: styles.row },
          React.createElement('span', { style: styles.label }, drop.date),
          React.createElement('span', { style: styles.value },
            `命中率 ${formatRatio(drop.from)} 降到 ${formatRatio(drop.to)}，丢失缓存读 ${formatNumber(drop.tokensLost)} tokens`))))),
    React.createElement('div', { style: styles.subTitle }, '可能原因（推断，不是结论）'),
    React.createElement(Notice, { tone: 'hint' }, inference.note || '宿主没有提供推断说明。'),
    causes.length === 0
      ? React.createElement(Notice, { tone: 'hint' }, '没有突降记录，因此没有候选原因。')
      : causes.map((item) => React.createElement('div', { key: item.date, style: styles.itemBox },
        React.createElement('div', { style: styles.row },
          React.createElement('span', { style: styles.label }, `${item.date} 日出降`),
          React.createElement('span', { style: styles.value }, `丢失缓存读 ${formatNumber(item.tokensLost)} tokens`)),
        React.createElement('ul', { style: styles.list }, (item.causes || []).map((cause) => React.createElement('li', {
          key: cause.cause, style: styles.hint
        }, `${cause.label}（${cause.certainty || '推断'}）：${cause.basis}`)))))
  );
}

/**
 * 费用与缓存面板。自行读取 `/tg/api`，不接收任何来自宿主的 owner props。
 */
export function CostPanel() {
  const [state, setState] = useState(INITIAL);
  const [seq, setSeq] = useState(0);

  const load = useCallback(async (refresh) => {
    const [cost, cache] = await Promise.all([
      tryConsole('insights.cost', refresh === true ? { refresh: true } : {}),
      tryConsole('insights.cache', refresh === true ? { refresh: true } : {})
    ]);
    return { cost, cache };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true }));
    load(seq > 0).then((outcome) => {
      if (cancelled) return;
      setState({
        loading: false,
        cost: outcome.cost.ok ? outcome.cost.data : null,
        cache: outcome.cache.ok ? outcome.cache.data : null,
        costError: outcome.cost.error,
        cacheError: outcome.cache.error,
        sampledAt: Date.now()
      });
    }).catch((error) => {
      if (cancelled) return;
      setState({
        loading: false,
        cost: null,
        cache: null,
        costError: error,
        cacheError: error,
        sampledAt: Date.now()
      });
    });
    return () => {
      cancelled = true;
    };
  }, [load, seq]);

  const failure = state.costError || state.cacheError;
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: () => { setSeq((value) => value + 1); },
        busy: state.loading === true,
        busyText: '正在采样…'
      }, '重新采样'),
      React.createElement('span', { style: styles.hint }, state.sampledAt ? `上次采样 ${formatDateTime(state.sampledAt)}` : '尚未采样')),
    failure
      ? React.createElement(Notice, { tone: 'error' },
        `读取费用或缓存失败：${failure.message}${failure.code ? `（${failure.code}）` : ''}`)
      : null,
    React.createElement(CostCard, { data: state.cost, error: state.costError }),
    React.createElement(CacheCard, { data: state.cache, error: state.cacheError }));
}
