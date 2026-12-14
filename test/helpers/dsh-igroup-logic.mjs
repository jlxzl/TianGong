/**
 * 天工 DSH 版 I 组验收共用逻辑：合成敏感标记、残片扫描、脱敏标记判定与跨端送达读取。
 *
 * 供 scripts/dsh-cross-host-check.mjs、scripts/dsh-privacy-perf-check.mjs 与
 * test/dsh-igroup.test.mjs 共用同一份实现，避免三条入口各写一套口径后互相漂移。
 *
 * 约束：
 * - 只依赖 node 内置模块与 src 下只读的共享核心；不启动宿主进程、不联网、不读写真实 profile；
 * - 所有写入都落在调用方传入的临时目录，不落到本机真实插件数据目录与本机真实天工目录；
 * - 合成标记在源码里分片拼接，仓库自身不出现可直接命中的凭据；
 * - 残片口径与 test/secret-*.test.mjs 一致：按连续 8 个字符比对，避免先截断后脱敏留下的半截凭据。
 */

import { existsSync, rmSync } from 'node:fs';
import { saveMemory } from '../../src/core/memory-service.mjs';
import { rebuildMemoryIndex } from '../../src/core/evolution-store.mjs';
import { workspaceHash } from '../../src/core/workspace-key.mjs';
import {
  clearMemoryIndexHookCache,
  computeSessionStartDelivery,
  getMemoryIndexPathForHook,
  loadDeliverableEntries,
  readMemoryIndexForHook,
  resolveDeliveryScope
} from '../../src/modules/quota-guard/memory-delivery-index.mjs';

/** 残片比对长度：连续 8 字命中即视为未脱敏 */
export const SECRET_FRAGMENT_CHARS = 8;

/** 脱敏标记：三套机制各自的可见痕迹 */
export const REDACTION_MARKERS = Object.freeze({
  maskedToken: '***',
  userHome: '<USER_HOME>',
  unifiedPrefix: '[已脱敏:',
  errorText: '<REDACTED_ON_ERROR>'
});

/**
 * 合成敏感标记（全部为假值，仅为验收构造）：
 * - apiKey：形如 sk-proj-… 的密钥，命中统一凭据规则的 cloud_key 与通用 SECRET_PATTERNS；
 * - jwt/bearer：形如 Bearer eyJ….eyJ….… 的令牌，只由统一凭据规则的 platform_token 识别；
 * - userPath：形如 C:\Users\<name>\… 的个人绝对路径，只由个人路径规则替换为 <USER_HOME>。
 */
const API_KEY_HEAD = 'sk-' + 'proj-';
const JWT_SEGMENTS = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJkZXYtYWNjb3VudCJ9', 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'];
const SYNTHETIC_USER_NAME = 'tg-qa-synthetic';

export const SYNTHETIC_MARKERS = Object.freeze({
  apiKey: API_KEY_HEAD + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
  jwt: JWT_SEGMENTS.join('.'),
  bearer: 'Bearer ' + JWT_SEGMENTS.join('.'),
  userName: SYNTHETIC_USER_NAME,
  userPath: ['C:', 'Users', SYNTHETIC_USER_NAME, 'work', 'notes', 'plan.md'].join('\\')
});

/**
 * 残片扫描目标：userPath 只比对「用户名之后」的片段。
 * 原因是本机临时目录本身就在 C:\Users\<真实用户名>\AppData\Local\Temp 下，
 * 只比对 C:\Users 这一段会被临时目录自身命中，判定失去意义。
 */
export const RESIDUAL_TARGETS = Object.freeze([
  Object.freeze({ name: 'apiKey', value: SYNTHETIC_MARKERS.apiKey }),
  Object.freeze({ name: 'jwt', value: SYNTHETIC_MARKERS.jwt }),
  Object.freeze({ name: 'userPath', value: SYNTHETIC_MARKERS.userPath, matchFrom: SYNTHETIC_MARKERS.userName })
]);

/** 把任意值（对象、数组、Buffer、Error）转成用于残片扫描的文本 */
export function asScanText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('latin1');
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 查找文本里残留的凭据片段。返回 [{ name, fragment }]，为空表示没有命中。
 * 默认不区分大小写：宿主可能把标识转小写后再落盘。
 */
export function findResidualFragments(value, targets = RESIDUAL_TARGETS, options = {}) {
  const fragmentChars = Number.isInteger(options.fragmentChars) && options.fragmentChars > 0
    ? options.fragmentChars
    : SECRET_FRAGMENT_CHARS;
  const caseInsensitive = options.caseInsensitive !== false;
  const raw = asScanText(value);
  const haystack = caseInsensitive ? raw.toLowerCase() : raw;
  const found = [];
  for (const target of targets) {
    if (!target || typeof target.value !== 'string') continue;
    const from = typeof target.matchFrom === 'string' && target.matchFrom
      ? target.value.indexOf(target.matchFrom)
      : 0;
    const needleText = from > 0 ? target.value.slice(from) : target.value;
    const needle = caseInsensitive ? needleText.toLowerCase() : needleText;
    if (!needle) continue;
    if (needle.length < fragmentChars) {
      if (haystack.includes(needle)) found.push({ name: target.name, fragment: needleText });
      continue;
    }
    for (let i = 0; i + fragmentChars <= needle.length; i += 1) {
      const fragment = needle.slice(i, i + fragmentChars);
      if (haystack.includes(fragment)) {
        found.push({ name: target.name, fragment: needleText.slice(i, i + fragmentChars) });
        break;
      }
    }
  }
  return found;
}

/** 残片命中的可读描述（用于失败原因） */
export function describeResiduals(value, targets = RESIDUAL_TARGETS) {
  const found = findResidualFragments(value, targets);
  if (found.length === 0) return '';
  return found.map((item) => `${item.name} 残留片段 ${JSON.stringify(item.fragment)}`).join('；');
}

/** 某段文本里出现了哪些脱敏痕迹 */
export function redactionEvidence(value) {
  const text = asScanText(value);
  const labels = ['密钥', '令牌', '凭据', '口令'].filter((label) => text.includes(label));
  return {
    // 产品统一种类的掩码有两种写法：历史 `***` 与当前「[已脱敏:令牌]」；两者都算已脱敏。
    maskedToken: text.includes(REDACTION_MARKERS.maskedToken) || text.includes(REDACTION_MARKERS.unifiedPrefix),
    userHome: text.includes(REDACTION_MARKERS.userHome),
    unifiedMark: text.includes(REDACTION_MARKERS.unifiedPrefix),
    errorMark: text.includes(REDACTION_MARKERS.errorText),
    labels
  };
}

/**
 * 临时改写天工目录解析：让「本端独立数据目录 + 两端共享天工库」的形态成立。
 * 还原时把两个环境变量都恢复原值，避免影响同进程的其他用例。
 */
export function withSharedTiangongHome(tiangongHome, fn) {
  const previousHome = process.env.TIANGONG_HOME;
  const previousPerDataDir = process.env.TIANGONG_HOME_PER_DATA_DIR;
  process.env.TIANGONG_HOME = tiangongHome;
  process.env.TIANGONG_HOME_PER_DATA_DIR = '';
  try {
    return fn();
  } finally {
    if (previousHome === undefined) delete process.env.TIANGONG_HOME;
    else process.env.TIANGONG_HOME = previousHome;
    if (previousPerDataDir === undefined) delete process.env.TIANGONG_HOME_PER_DATA_DIR;
    else process.env.TIANGONG_HOME_PER_DATA_DIR = previousPerDataDir;
  }
}

/**
 * 在某一端的插件数据目录里写一条项目记忆（走即时记忆的同一份实现，不伪造数据库）。
 * 记忆原件与 evolution.db 落在共享天工目录，送达索引落在该端自己的数据目录。
 */
export function writeProjectMemory({ dataDir, tiangongHome, workspaceRoot, title, body, why, howToApply, hosts = [] }) {
  return withSharedTiangongHome(tiangongHome, () => saveMemory({
    type: 'project',
    title,
    body,
    why,
    howToApply,
    workspaceRoot,
    ...(Array.isArray(hosts) && hosts.length > 0 ? { hosts } : {})
  }, { dataDir, tiangongHome, actor: 'model', source: 'memory_save' }));
}

/** 某一端自己的送达索引路径（projects/<工作区哈希>/memory-index.json） */
export function hostIndexPath(dataDir, workspaceRoot) {
  return getMemoryIndexPathForHook(workspaceHash(workspaceRoot, { requireExists: false }), { dataDir });
}

/** 清掉某一端的送达索引与进程内缓存，模拟「这一端还没同步过」 */
export function clearHostIndex({ dataDir, workspaceRoot }) {
  const path = hostIndexPath(dataDir, workspaceRoot);
  if (existsSync(path)) rmSync(path, { force: true });
  clearMemoryIndexHookCache();
  return path;
}

/**
 * 按共享天工库重建某一端的送达索引（AG 后台维护器与面板同步用的是同一个函数）。
 * 重建写入的是这一端自己的数据目录，不碰另一端的索引。
 */
export function rebuildHostIndex({ dataDir, workspaceRoot, tiangongHome }) {
  const wsHash = workspaceHash(workspaceRoot, { requireExists: false });
  return withSharedTiangongHome(tiangongHome, () => {
    const result = rebuildMemoryIndex(wsHash, { dataDir, stackTags: [] });
    clearMemoryIndexHookCache();
    return result;
  });
}

/** 读取某一端索引里的可送达条目（按宿主标识过滤），再算一次开局送达文本 */
export function deliveredText({ dataDir, workspaceRoot, host = 'dsh' }) {
  const ctx = { dataDir };
  const scope = resolveDeliveryScope({ workspaceRoot, workspacePaths: [workspaceRoot] }, ctx);
  const entries = loadDeliverableEntries(scope, ctx, host);
  const computed = computeSessionStartDelivery({ entries, isSubsession: false });
  return {
    wsHash: scope.wsHash,
    count: entries.length,
    titles: entries.map((entry) => entry.title),
    text: computed && computed.rendered ? String(computed.rendered.text || '') : ''
  };
}

/**
 * 跨端读取断言的核心序列（纯函数 + 临时目录，不启动宿主）：
 * 1. 清掉读端索引后读到空，证明送达索引按宿主数据目录分开存放；
 * 2. 读端按共享天工库重建索引后，索引与送达文本里出现写入端的条目。
 * 返回 { hadEntryBeforeRender, afterTitles, text, indexPath }，由调用方逐条断言。
 */
export function crossHostRead({ readerDataDir, workspaceRoot, tiangongHome, title, host = 'dsh' }) {
  const indexPath = clearHostIndex({ dataDir: readerDataDir, workspaceRoot });
  const wsHash = workspaceHash(workspaceRoot, { requireExists: false });
  const beforeIndex = readMemoryIndexForHook(wsHash, { dataDir: readerDataDir });
  const beforeText = deliveredText({ dataDir: readerDataDir, workspaceRoot, host }).text;
  rebuildHostIndex({ dataDir: readerDataDir, workspaceRoot, tiangongHome });
  const afterIndex = readMemoryIndexForHook(wsHash, { dataDir: readerDataDir });
  const after = deliveredText({ dataDir: readerDataDir, workspaceRoot, host });
  return {
    indexPath,
    hadIndexBefore: Boolean(beforeIndex),
    hadTextBefore: Boolean(beforeText),
    beforeText,
    afterTitles: Array.isArray(afterIndex?.entries) ? afterIndex.entries.map((entry) => entry.title) : [],
    afterCount: after.count,
    text: after.text,
    containsTitle: after.text.includes(title)
  };
}
