/**
 * Antigravity 宿主事实注册入口
 *
 * 只做一件事：加载本地数据库访问层，并把它的读取能力注册为宿主事实提供者。
 * - Antigravity 进程入口（钩子调度、Sidecar、MCP、脚本）与单测预载显式引入本模块，
 *   保证不经过调度器的直调路径也能拿到真实会话事实（回归：规则补丁「有活动会话要排队」判定）
 * - DSH 宿主不引入本模块，因此本地数据库访问层不会进入 DSH 打包产物
 * - 注册幂等、可重复调用；数据库访问层自身加载时也会注册一次，本模块只做显式对齐
 */

import { createAntigravityHostFactsProvider } from './antigravity-db.mjs';
import { setHostFactsProvider } from './host-facts.mjs';

/**
 * 显式（重新）注册 Antigravity 宿主事实提供者，返回恢复旧值的 disposer
 */
export function ensureAntigravityHostFacts() {
  return setHostFactsProvider(createAntigravityHostFactsProvider());
}

ensureAntigravityHostFacts();
