/**
 * 客户端产物可物化门禁：按 DSH 宿主模块表语义真正执行一次 factory。
 *
 * 只做静态解析不够——宿主在物化时才把 `require` 交给 factory，
 * 缺少 module/exports 外壳会在这一步才炸。本用例用 vm 复刻宿主行为。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClient } from './helpers/dsh-client.mjs';

test('客户端产物可按宿主模块表物化并导出插件面', () => {
  const { exported, required } = loadClient();
  assert.equal(exported.name, '@tiangong/dsh');
  // vm 里产出的数组属于另一个 realm，跨 realm 的 deepEqual 会因原型不同失败。
  assert.equal(Array.from(exported.inject).join(','), 'slots');
  assert.equal(typeof exported.apply, 'function');
  for (const component of ['TiangongSettings', 'MemoryPanel', 'SearchPanel', 'FleetPanel', 'CostPanel', 'EvolutionPanel', 'renderSearchBody', 'renderFleetBody']) {
    assert.equal(typeof exported[component], 'function', `缺少组件 ${component}`);
  }
  assert.ok(required.includes('react'), '应请求宿主提供的 React');
  assert.ok(
    required.every((name) => name === 'react' || name === 'react-dom'),
    `只应请求宿主模块表里的 react / react-dom，实际：${required.join(',')}`
  );
});

test('插槽注册：设置分区与会话面板分栏的 name/id/order/label 符合宿主契约', () => {
  const { exported } = loadClient();

  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(key, callback) {
        injected.push(key);
        callback();
        return () => {};
      },
      register(options, component) {
        registered.push({ options, component });
        return () => {};
      }
    }
  };
  exported.apply(ctx);

  assert.deepEqual(injected, [
    'settings.section',
    'conversation.session.panel.section',
    'conversation.input.right',
    'conversation.input.overlay'
  ]);
  assert.equal(registered.length, 5, '设置分区 + 记忆/检索分栏 + 工具栏按钮 + 记忆浮层共五处注册');

  // 按 id 查找：新增分栏后不再依赖注册顺序。
  const settingsEntry = registered.find((entry) => entry.options.name === 'settings.section' && entry.options.id === 'tiangong');
  const memoryEntry = registered.find((entry) =>
    entry.options.name === 'conversation.session.panel.section' && entry.options.id === 'tiangong-memory');
  const searchEntry = registered.find((entry) =>
    entry.options.name === 'conversation.session.panel.section' && entry.options.id === 'tiangong-search');
  assert.ok(settingsEntry, '缺少 settings.section 的 tiangong 注册');
  assert.ok(memoryEntry, '缺少 conversation.session.panel.section 的 tiangong-memory 注册');
  assert.ok(searchEntry, '缺少 conversation.session.panel.section 的 tiangong-search 注册');

  const settings = settingsEntry.options;
  assert.equal(settings.name, 'settings.section');
  assert.equal(settings.id, 'tiangong');
  assert.equal(settings.order, 60);
  assert.equal(typeof settings.label, 'function');
  assert.equal(settings.label(), '天工');
  assert.equal(settingsEntry.component, exported.TiangongSettings);

  const panel = memoryEntry.options;
  assert.equal(panel.name, 'conversation.session.panel.section');
  assert.equal(panel.id, 'tiangong-memory');
  assert.equal(panel.order, 120);
  assert.equal(typeof panel.label, 'function');
  assert.equal(panel.label(), '记忆');
  assert.equal(memoryEntry.component, exported.MemoryPanel);

  const search = searchEntry.options;
  assert.equal(search.name, 'conversation.session.panel.section');
  assert.equal(search.id, 'tiangong-search');
  assert.equal(search.order, 130);
  assert.equal(typeof search.label, 'function');
  assert.equal(search.label(), '检索');
  assert.equal(searchEntry.component, exported.SearchPanel);
  const composerIds = registered
    .filter((entry) => entry.options.name.startsWith('conversation.input.'))
    .map((entry) => entry.options.id)
    .sort();
  assert.deepEqual(composerIds, ['tiangong-memory-overlay', 'tiangong-memory-toggle']);
});

test('插槽注册：目标插槽缺失或重复注册时不抛错（不拖垮宿主插件装载）', () => {
  const errors = [];
  const { exported } = loadClient({ error: message => errors.push(message) });
  // 插槽服务缺失、插槽未声明或注册抛错时都不能拖垮宿主插件装载。
  assert.doesNotThrow(() => { exported.apply({ slots: undefined }); });
  assert.doesNotThrow(() => {
    exported.apply({
      slots: {
        inject() { throw new Error('slot "conversation.session.panel.section" is not declared'); },
        register() { throw new Error('不应在插槽缺失时注册'); }
      }
    });
  });

  const ctx = {
    slots: {
      inject(key, callback) {
        callback();
        return () => {};
      },
      register() {
        throw new Error('slot "settings.section" is not declared');
      }
    }
  };
  assert.doesNotThrow(() => { exported.apply(ctx); });
  assert.ok(errors.some(message => message.includes('settings.section')), '注册失败应记录对应插槽');
});
