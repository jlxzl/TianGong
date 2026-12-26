/**
 * 天工（TianGong）用户级目录契约（~/.tiangong，可用环境变量 TIANGONG_HOME 改位置）
 * - 跨宿主共享：记忆文件、常驻规则、技能库、演进数据库；各宿主插件数据目录只保留本宿主运行状态
 * - 项目记忆目录名为「工作区目录名-工作区哈希前 8 位」，内含 MEMORY.md 索引与 workspace.json
 * - config.json 读取容忍 UTF-8 BOM；读不出（损坏、不是 UTF-8、超限）时不回退默认值、不写回，原文件备份到 backups/ 并返回错误
 * - 零第三方依赖、全链路 Fail-Open、所有写入 UTF-8 无 BOM
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { checkJsonSource, parseCheckedJson } from './checked-json.mjs';
import { findCredentials, redactCredentialsDeep } from './privacy-redact.mjs';

/** 操作路径不能通过替换文本修补。拒绝旧清洗结果作为新的读写目标。 */
export function unsafeMemoryPath(path) {
  const raw = String(path ?? '');
  return raw.includes('[已脱敏:') || findCredentials(raw).length > 0;
}

/** 原件备份必须能按字节还原，任一常用编码检出凭据或检查失败就不生成副本。 */
export function unsafeToBackupBytes(bytes) {
  // 二进制容器中的 UTF-16 文本可能从奇数字节开始，两种字节序都检查两种对齐方式。
  for (const [encoding, offset = 0] of [
    ['utf-8'], ['utf-16le'], ['utf-16be'], ['utf-16le', 1], ['utf-16be', 1],
    ['gbk'], ['big5'], ['euc-kr'], ['shift_jis'], ['windows-1252']
  ]) {
    try {
      const text = new TextDecoder(encoding).decode(bytes.subarray(offset));
      if (findCredentials(text).length) return true;
      if (/^\s*[[{]/.test(text)) {
        let parsed;
        try { parsed = JSON.parse(text); } catch {
          // 语法损坏时无法从转义序列还原键名和值，不能把原件当作已检查过的明文。
          if (/\\u[\da-f]{4}/i.test(text)) return true;
          continue;
        }
        if (checkJsonSource(text, parsed).duplicate) return true;
        const result = redactCredentialsDeep(parsed);
        if (result.count || result.failed) return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

export const TIANGONG_HOME_ENV = 'TIANGONG_HOME';
/**
 * 隔离开关：置为 1 时，显式传入的插件数据目录（或 PLUGIN_DATA）各自带一个嵌套天工目录 <dataDir>/.tiangong-home，
 * 供单元测试与隔离实机实例在同一进程内使用多个互不干扰的天工目录；正式运行不设置
 */
export const TIANGONG_HOME_PER_DATA_DIR_ENV = 'TIANGONG_HOME_PER_DATA_DIR';
export const NESTED_TIANGONG_HOME_DIRNAME = '.tiangong-home';
export const TIANGONG_HOME_DIRNAME = '.tiangong';
export const TIANGONG_DIR_VERSION = 1;
export const PROJECT_DIR_HASH_CHARS = 8;
export const MAX_PROJECT_DIR_NAME_CHARS = 40;

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_WORKSPACE_JSON_BYTES = 16 * 1024;
/** config.json 读不出时的错误码（调用方据此按「读不到」处理，不把默认值当真） */
export const TIANGONG_CONFIG_UNREADABLE = 'CONFIG_UNREADABLE';
const CONFIG_BACKUP_STATE_NAME = 'config-backup.json';
const CONFIG_UNREADABLE_TEXT = Object.freeze({
  linked: '是用户自管的链接或硬链接，请改用普通文件',
  not_file: '不是普通文件',
  read_error: '读取失败',
  too_large: '超过 256 KB',
  encoding: '不是 UTF-8 文本',
  empty: '是空文件',
  parse_error: '不是合法的 JSON',
  unchecked: '含疑似凭据或无法无损读写',
  not_object: '顶层不是对象'
});
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// 进程内「工作区哈希 -> 项目记忆目录」解析缓存（键含天工目录，目录被删除时自动失效）
const projectDirCache = new Map();
const MAX_PROJECT_DIR_CACHE = 512;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 解析天工用户级目录：显式传入 > 环境变量 TIANGONG_HOME > ~/.tiangong
 * @param {string | { tiangongHome?: string }} [opts]
 */
export function resolveTiangongHome(opts) {
  if (typeof opts === 'string' && opts.trim()) {
    return resolve(opts.trim());
  }
  const explicit = isPlainObject(opts) ? opts.tiangongHome : '';
  if (typeof explicit === 'string' && explicit.trim()) {
    return resolve(explicit.trim());
  }
  const envHome = process.env[TIANGONG_HOME_ENV];
  if (typeof envHome === 'string' && envHome.trim()) {
    return resolve(envHome.trim());
  }
  return join(homedir(), TIANGONG_HOME_DIRNAME);
}

/**
 * 供接收插件数据目录参数的数据模块解析天工目录：显式 tiangongHome > 隔离开关下的嵌套目录 > resolveTiangongHome()
 * @param {string | { dataDir?: string, appDataDir?: string, tiangongHome?: string }} [dataDirOrOpts]
 */
export function resolveTiangongHomeForData(dataDirOrOpts) {
  const opts = typeof dataDirOrOpts === 'string'
    ? { dataDir: dataDirOrOpts }
    : (isPlainObject(dataDirOrOpts) ? dataDirOrOpts : {});
  if (typeof opts.tiangongHome === 'string' && opts.tiangongHome.trim()) {
    return resolve(opts.tiangongHome.trim());
  }
  if (process.env[TIANGONG_HOME_PER_DATA_DIR_ENV] === '1') {
    let explicitDir = '';
    if (typeof opts.dataDir === 'string' && opts.dataDir.trim()) {
      explicitDir = opts.dataDir.trim();
    } else if (typeof opts.appDataDir === 'string' && opts.appDataDir.trim()) {
      explicitDir = join(opts.appDataDir.trim(), 'plugin_data', 'tiangong');
    } else if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
      explicitDir = process.env.PLUGIN_DATA.trim();
    }
    if (explicitDir) return join(resolve(explicitDir), NESTED_TIANGONG_HOME_DIRNAME);
  }
  return resolveTiangongHome();
}

export function getTiangongConfigPath(opts) {
  return join(resolveTiangongHome(opts), 'config.json');
}

export function getTiangongDbDir(opts) {
  return join(resolveTiangongHome(opts), 'db');
}

export function getTiangongMemoryDir(opts) {
  return join(resolveTiangongHome(opts), 'memory');
}

/**
 * 只在指定天工目录的真实边界内操作。逐层检查已存在的分量（包括悬空链接与 Windows 联接），
 * 缺失的后缀允许新建。用户手工链接的文件由用户管理，原子替换会把链接拆成两份，故不接管。
 */
export function isManagedHomePath(home, path, { directory = false } = {}) {
  return Boolean(inspectManagedHomePath(home, path, directory, false));
}

// 逐段检查时保留末段的文件信息，供只读索引直接核对大小和纳秒时间戳。
// 缺失的后缀可新建，但不能把已检查的父目录误作文件。
function inspectManagedHomePath(home, path, directory, bigint) {
  try {
    const root = resolve(home);
    const rel = relative(root, resolve(path));
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
    const parts = rel.split(sep);
    let current = root;
    let last = root;
    let leaf;
    for (let i = 0; i < parts.length; i += 1) {
      current = join(current, parts[i]);
      const st = lstatSync(current, { throwIfNoEntry: false, bigint: bigint && i === parts.length - 1 });
      if (!st) break;
      if (st.isSymbolicLink()) return false;
      if (directory || i < parts.length - 1) {
        if (!st.isDirectory()) return false;
      } else if (!st.isFile() || st.nlink > 1) {
        return false;
      }
      last = current;
      if (i === parts.length - 1) leaf = st;
    }
    if (last !== root) {
      const actual = relative(realpathSync.native(root), realpathSync.native(last));
      if (!actual || actual === '..' || actual.startsWith('..' + sep) || isAbsolute(actual)) return false;
    }
    return { leaf };
  } catch {
    return false;
  }
}

function checkConfigTarget(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink() || (st?.isFile() && st.nlink > 1)) {
    throw new Error('配置文件为用户自管的链接或硬链接，不能替换');
  }
}

/** 管理目录下的可写文件。包括锁文件在内，写入前要先排除链接和不可直接使用的路径。 */
export function assertManagedFile(root, path, { bigint = false } = {}) {
  const checked = !unsafeMemoryPath(path) && !lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() &&
    inspectManagedHomePath(root, path, false, bigint);
  if (!checked) {
    throw new Error('文件路径含疑似凭据、链接或不在指定目录内，已保留原件');
  }
  return checked.leaf;
}

/** 对用户可能手改的配置与管理记录，在替换前再次比对原始字节，防止覆盖并发修改。 */
export function readManagedRecord(root, path, { maxBytes = 1024 * 1024, allowBom = true } = {}) {
  let originalStat;
  const read = () => {
    assertManagedFile(root, path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.size > maxBytes) throw new Error('配置文件超过大小上限，已保留原件');
    const buf = readFileSyncWithRetry(path, { encoding: null });
    if (!buf || stat.size !== buf.length) throw new Error('配置文件读取不完整，已保留原件');
    originalStat ??= stat;
    return buf;
  };
  const original = read();
  let value = null;
  if (original) {
    if (!allowBom && original.subarray(0, 3).equals(Buffer.from('\uFEFF'))) throw new Error('配置文件不能含 BOM');
    value = parseCheckedJson(STRICT_UTF8.decode(original));
    if (!isPlainObject(value)) throw new Error('配置文件顶层不是对象，已保留原件');
  }
  function check() {
    const current = read();
    if (original ? !current?.equals(original) : current) throw new Error('配置文件已变化，请重新读取');
  }
  function write(next) {
    const content = JSON.stringify(next, null, 2) + '\n';
    if (Buffer.byteLength(content) > maxBytes) throw new Error('修改后超过配置文件大小上限，已保留原件');
    if (!isPlainObject(parseCheckedJson(content))) throw new Error('配置文件顶层必须为对象');
    check();
    atomicWriteFileSync(path, content, { beforeReplace: check });
  }
  // 让已确认的产物只能匹配同一份原件，同文重写和替换也需重新核验。
  function fingerprint() {
    if (!original) return '';
    const { dev, ino, birthtimeMs, mtimeMs } = originalStat;
    return createHash('sha256').update(JSON.stringify([dev, ino, birthtimeMs, mtimeMs])).update(original).digest('hex');
  }
  return { value, check, write, fingerprint };
}

/** 对受管目录下的原始文件（不要求为合法 JSON）计算与 readManagedRecord 同口径的指纹，用于绑定导入失败原件。 */
export function digestManagedFile(root, path, { maxBytes = 1024 * 1024 } = {}) {
  assertManagedFile(root, path);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return '';
  if (stat.size > maxBytes) throw new Error('配置文件超过大小上限，已保留原件');
  const buf = readFileSyncWithRetry(path, { encoding: null });
  if (!buf || stat.size !== buf.length) throw new Error('配置文件读取不完整，已保留原件');
  const { dev, ino, birthtimeMs, mtimeMs } = stat;
  return createHash('sha256').update(JSON.stringify([dev, ino, birthtimeMs, mtimeMs])).update(buf).digest('hex');
}

export function getGlobalMemoryDir(opts) {
  return join(getTiangongMemoryDir(opts), 'global');
}

export function getProjectsMemoryRoot(opts) {
  return join(getTiangongMemoryDir(opts), 'projects');
}

export function getTiangongBackupsDir(opts) {
  return join(resolveTiangongHome(opts), 'backups');
}

export function getPersonalDocsDir(opts) {
  return join(resolveTiangongHomeForData(opts), 'personal');
}

/**
 * 默认配置：
 * - hosts.<宿主>.enabled：天工技能库生成到该宿主的用户级技能目录（AG 默认开；Claude 默认关，没有 Claude 配置目录时不可开）
 * - imports.<来源>：外部记忆导入（默认关闭）；links 为编码目录名到工作区的手动关联，hintDismissedAt 为一次性提示关闭时间，
 *   everEnabledAt 为第一次开启导入的时间（开启过又关闭的来源不再低频检测、不再提示）
 * - personalDocs：用户个人情景规则与环境文档节级只读索引配置（默认开启；无文件/无登记源时零开销）
 */
export function buildDefaultTiangongConfig(now = Date.now()) {
  return {
    dirVersion: TIANGONG_DIR_VERSION,
    createdAt: new Date(Number(now) || Date.now()).toISOString(),
    hosts: {
      antigravity: { enabled: true },
      claude: { enabled: false }
    },
    imports: {
      claude: { enabled: false, links: {}, hintDismissedAt: 0, everEnabledAt: 0 }
    },
    personalDocs: {
      enabled: true,
      sources: [],
      auditReminderDismissedAt: 0
    }
  };
}

function mergeConfigDefaults(defaults, current) {
  if (!isPlainObject(current)) return defaults;
  const out = { ...defaults };
  for (const [key, val] of Object.entries(current)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (isPlainObject(val) && isPlainObject(defaults[key])) {
      out[key] = mergeConfigDefaults(defaults[key], val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * 读 config.json 的原始内容：{ ok, exists, raw, hadBom } 或 { ok: false, reason, buf, detail }
 * 容忍 UTF-8 BOM；按严格 UTF-8 解码（GBK 等其他编码保存的文件按读不出处理，避免写回时把原字节换成替换字符）
 */
function loadConfigFile(cfgPath, { forDelivery = false } = {}) {
  let st;
  try {
    st = lstatSync(cfgPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, exists: false, raw: null, hadBom: false };
    return { ok: false, reason: 'read_error', buf: null, detail: String(err?.code || 'ERROR') };
  }
  if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) return { ok: false, reason: 'linked', buf: null };
  if (!st.isFile()) return { ok: false, reason: 'not_file', buf: null };
  if (forDelivery && st.size > MAX_CONFIG_BYTES) return { ok: false, reason: 'too_large', buf: null };
  let buf;
  try {
    buf = readFileSyncWithRetry(cfgPath, { encoding: null, maxRetries: forDelivery ? 0 : undefined });
  } catch (err) {
    return { ok: false, reason: 'read_error', buf: null, detail: String(err?.code || 'ERROR') };
  }
  if (buf === null) return { ok: true, exists: false, raw: null, hadBom: false };
  if (!Buffer.isBuffer(buf)) return { ok: false, reason: 'read_error', buf: null };
  if (buf.length > MAX_CONFIG_BYTES) return { ok: false, reason: 'too_large', buf };
  const hadBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let text;
  try {
    text = STRICT_UTF8.decode(hadBom ? buf.subarray(3) : buf);
  } catch {
    return { ok: false, reason: 'encoding', buf };
  }
  if (!text.trim()) return { ok: false, reason: 'empty', buf };
  let parsed;
  try {
    parsed = parseCheckedJson(text);
  } catch (error) {
    return error instanceof SyntaxError
      ? { ok: false, reason: 'parse_error', buf }
      : { ok: false, reason: 'unchecked', buf: null };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'not_object', buf };
  return { ok: true, exists: true, raw: parsed, hadBom, buf };
}

/**
 * 送达前只核对导入开关，不取锁、不重试、不备份。配置不存在按默认关闭，损坏或暂时读不到返回未知。
 */
export function readImportEnabledForDelivery(sourceId, opts = {}) {
  const home = resolveTiangongHomeForData(opts);
  const config = loadConfigFile(join(home, 'config.json'), { forDelivery: true });
  return config.ok ? config.raw?.imports?.[sourceId]?.enabled === true : null;
}

/**
 * 送达前无锁快速读取个人规则与环境文档索引配置：配置不存在按默认开启（无源即零开销）；配置损坏时 Fail-Open 返回关闭。
 */
export function readPersonalDocsConfigForDelivery(opts = {}) {
  const home = resolveTiangongHomeForData(opts);
  const config = loadConfigFile(join(home, 'config.json'), { forDelivery: true });
  if (!config.ok) {
    return { enabled: false, sources: [], auditReminderDismissedAt: 0, unreadable: true };
  }
  const section = isPlainObject(config.raw?.personalDocs) ? config.raw.personalDocs : {};
  return {
    enabled: section.enabled !== false,
    sources: Array.isArray(section.sources) ? section.sources : [],
    auditReminderDismissedAt: Number(section.auditReminderDismissedAt) || 0,
    unreadable: false
  };
}

/**
 * 读不出的 config.json 原样备份到 <天工目录>/backups/<时间>/config.json：同一内容只备份一次（按内容哈希记在 state/config-backup.json），
 * 返回备份路径；备份失败返回空串（Fail-Open，不影响「不写回」）
 */
function backupUnreadableConfig(home, buf, reason, nowMs = Date.now()) {
  try {
    if (unsafeMemoryPath(home) || unsafeToBackupBytes(buf)) return '';
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const statePath = join(home, 'state', CONFIG_BACKUP_STATE_NAME);
    assertManagedFile(home, statePath + '.lock');
    assertManagedFile(home, statePath);
    const known = (doc) => (doc && doc.sha256 === sha256 && typeof doc.path === 'string' && !unsafeMemoryPath(doc.path) &&
      isManagedHomePath(home, doc.path) && isManagedHomePath(getTiangongBackupsDir(home), doc.path) &&
      existsSync(doc.path) && readFileSync(doc.path).equals(buf) ? doc.path : '');
    const state = () => readManagedRecord(home, statePath, { maxBytes: 64 * 1024 });
    const prior = known(state().value);
    if (prior) return prior;
    return withFileLockSync(`${statePath}.lock`, () => {
      const record = state();
      const again = known(record.value);
      if (again) return again;
      const stamp = new Date(Number(nowMs) || Date.now()).toISOString().replace(/[:.]/g, '-');
      const dest = join(getTiangongBackupsDir(home), stamp, 'config.json');
      const check = () => {
        if (!isManagedHomePath(home, dest) || lstatSync(dest, { throwIfNoEntry: false })) throw new Error('备份目标不可用');
      };
      check();
      atomicWriteFileSync(dest, buf, { beforeReplace: check });
      if (!known({ sha256, path: dest })) return '';
      record.write({ sha256, path: dest, at: Number(nowMs) || Date.now(), reason });
      return dest;
    }, { timeoutMs: 500, staleMs: 10000 });
  } catch {
    return '';
  }
}

function unreadableConfigResult(cfgPath, reason, backupPath, detail = '') {
  const what = CONFIG_UNREADABLE_TEXT[reason] || '读不出';
  return {
    ok: false,
    code: TIANGONG_CONFIG_UNREADABLE,
    reason,
    path: cfgPath,
    backupPath,
    message: `天工配置文件 config.json ${what}${detail ? `（${detail}）` : ''}，天工不会改写它${backupPath ? `；原文件已备份到 ${backupPath}` : '；未生成安全备份，请手工检查原件'}`
  };
}

/**
 * 读取 config.json（不写 config.json）：
 * - 文件不存在：{ ok: true, exists: false, config: 默认配置, raw: null }
 * - 正常（容忍 UTF-8 BOM）：{ ok: true, exists: true, config: 默认值补齐后的配置, raw: 文件里的原对象, hadBom }
 * - 读不出（JSON 损坏、不是 UTF-8、空文件、超过 256 KB、读失败）：不回退默认值，返回
 *   { ok: false, code: 'CONFIG_UNREADABLE', reason, message, path, backupPath }，原文件按内容备份到天工目录 backups/（同一内容只备份一次）。
 *   调用方一律按「读不到」处理：不把默认值当真，不据此删除、停用或新建任何东西
 */
export function readTiangongConfig(opts, { now = Date.now() } = {}) {
  const home = resolveTiangongHome(opts);
  return configResult(home, loadConfigFile(join(home, 'config.json')), now);
}

function configResult(home, loaded, now) {
  const cfgPath = join(home, 'config.json');
  if (!loaded.ok) {
    const backupPath = loaded.buf ? backupUnreadableConfig(home, loaded.buf, loaded.reason, now) : '';
    return unreadableConfigResult(cfgPath, loaded.reason, backupPath, loaded.detail || '');
  }
  const defaults = buildDefaultTiangongConfig();
  return {
    ok: true,
    exists: loaded.exists,
    path: cfgPath,
    hadBom: loaded.hadBom,
    raw: loaded.raw,
    config: loaded.exists ? mergeConfigDefaults(defaults, loaded.raw) : defaults
  };
}

/**
 * 修改 config.json（在锁内读改写）：以文件里的原内容为底，只改补丁里出现的键（对象逐层合并，其余原样保留，不补默认值）；
 * 文件不存在时以默认配置为底。patch 也可以是函数 (原内容) => 补丁 | null，返回 null 表示不改。
 * 写回统一为 UTF-8 无 BOM（原文件带 BOM 时随这次写入去掉）；内容没变不写盘。
 * 读不出时不写，返回 readTiangongConfig 的错误；写入失败返回 { ok: false, code: 'CONFIG_WRITE_FAILED' }。
 * 成功返回 { ok: true, config, changed }
 */
export function updateTiangongConfig(patch, opts) {
  const home = resolveTiangongHome(opts);
  const cfgPath = join(home, 'config.json');
  try {
    const lock = join(home, 'state', 'config.lock');
    assertManagedFile(home, lock);
    assertManagedFile(home, cfgPath);
    return withFileLockSync(lock, () => {
      const loaded = loadConfigFile(cfgPath);
      const read = configResult(home, loaded, Date.now());
      if (!read.ok) return read;
      const base = read.exists ? structuredClone(read.raw) : buildDefaultTiangongConfig();
      const patchObj = typeof patch === 'function' ? patch(base) : patch;
      if (patchObj === null || patchObj === undefined) return { ok: true, config: read.config, changed: false };
      const next = mergeConfigDefaults(base, isPlainObject(patchObj) ? patchObj : {});
      if (next.dirVersion === undefined) next.dirVersion = TIANGONG_DIR_VERSION;
      const changed = !read.exists || JSON.stringify(next) !== JSON.stringify(read.raw);
      if (changed) {
        const inspected = redactCredentialsDeep(next);
        if (inspected.count || inspected.failed) {
          return { ok: false, code: 'SECRET_DETECTED', message: '配置含疑似凭据或检查失败，请手工检查 config.json 后重试' };
        }
        const content = JSON.stringify(next, null, 2) + '\n';
        if (Buffer.byteLength(content) > MAX_CONFIG_BYTES) throw new Error('配置文件超过大小上限');
        parseCheckedJson(content);
        const check = () => {
          assertManagedFile(home, cfgPath);
          const current = readFileSyncWithRetry(cfgPath, { encoding: null });
          if (loaded.buf ? !current?.equals(loaded.buf) : current) {
            throw new Error('配置文件已变化，请重新读取');
          }
        };
        atomicWriteFileSync(cfgPath, content, { beforeReplace: check });
      }
      return { ok: true, config: mergeConfigDefaults(buildDefaultTiangongConfig(), next), changed };
    }, { timeoutMs: 3000, staleMs: 30000 });
  } catch (err) {
    return {
      ok: false,
      code: 'CONFIG_WRITE_FAILED',
      path: cfgPath,
      message: `写入天工配置文件 config.json 失败：${String(err?.message || err)}`
    };
  }
}

/**
 * 面板用的配置状态：{ ok, path, exists } 或读不出时的 { ok: false, reason, message, backupPath }
 */
export function describeTiangongConfig(opts) {
  const read = readTiangongConfig(opts);
  if (read.ok) return { ok: true, path: read.path, exists: read.exists, hadBom: read.hadBom };
  return { ok: false, code: read.code, reason: read.reason, path: read.path, message: read.message, backupPath: read.backupPath };
}

/**
 * 确保天工目录骨架存在：config.json、db/、memory/global/、memory/projects/
 * 幂等、Fail-Open，返回 { ok, home, created }
 */
export function ensureTiangongHome(opts, { now = Date.now() } = {}) {
  const home = resolveTiangongHome(opts);
  let created = false;
  try {
    if (!existsSync(home)) created = true;
    for (const dir of [home, getTiangongDbDir(home), getGlobalMemoryDir(home), getProjectsMemoryRoot(home)]) {
      if (dir !== home && !isManagedHomePath(home, dir, { directory: true })) {
        return { ok: false, home, created, error: '天工目录中有用户自管的链接或不可用的路径' };
      }
      mkdirSync(dir, { recursive: true });
    }
    const cfgPath = getTiangongConfigPath(home);
    if (!existsSync(cfgPath)) {
      atomicWriteFileSync(cfgPath, `${JSON.stringify(buildDefaultTiangongConfig(now), null, 2)}\n`, { beforeReplace: checkConfigTarget });
    }
    return { ok: true, home, created };
  } catch (err) {
    return { ok: false, home, created, error: String(err?.message || err) };
  }
}

/**
 * 把工作区目录名清洗为可跨平台使用的目录名片段（去掉非法字符与首尾点空格，限长）
 */
export function sanitizeProjectDirName(rawName) {
  if (unsafeMemoryPath(rawName)) return 'workspace';
  const cleaned = String(rawName ?? '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '');
  const chars = Array.from(cleaned).slice(0, MAX_PROJECT_DIR_NAME_CHARS).join('');
  return chars.replace(/[.\-\s]+$/g, '') || 'workspace';
}

function normalizeHash(workspaceHash) {
  const raw = String(workspaceHash ?? '').trim();
  if (unsafeMemoryPath(raw)) return '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw) && !/^[.-]+$/.test(raw) ? raw : '';
}

function readWorkspaceJsonHash(dirPath) {
  try {
    const p = join(dirPath, 'workspace.json');
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_WORKSPACE_JSON_BYTES) return '';
    const parsed = JSON.parse(String(readFileSyncWithRetry(p) || ''));
    return normalizeHash(parsed?.workspaceHash);
  } catch {
    return '';
  }
}

function setProjectDirCache(key, value) {
  if (!projectDirCache.has(key) && projectDirCache.size >= MAX_PROJECT_DIR_CACHE) {
    const oldest = projectDirCache.keys().next().value;
    if (oldest !== undefined) projectDirCache.delete(oldest);
  }
  projectDirCache.set(key, value);
}

/**
 * 查找工作区对应的项目记忆目录（按「-哈希前 8 位」后缀匹配并以 workspace.json 的完整哈希消歧）
 * 未找到返回空串；不创建目录
 */
export function findProjectMemoryDir(workspaceHash, opts) {
  const wsHash = normalizeHash(workspaceHash);
  if (!wsHash) return '';
  const root = getProjectsMemoryRoot(opts);
  const cacheKey = `${root}\u0000${wsHash}`;
  const cached = projectDirCache.get(cacheKey);
  const home = resolveTiangongHome(opts);
  if (cached && existsSync(cached) && isManagedHomePath(home, cached, { directory: true })) return cached;
  projectDirCache.delete(cacheKey);
  if (!existsSync(root) || !isManagedHomePath(home, root, { directory: true })) return '';
  const suffix = `-${wsHash.slice(0, PROJECT_DIR_HASH_CHARS)}`.toLowerCase();
  let fallback = '';
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith(suffix)) continue;
      const full = join(root, entry.name);
      if (!isManagedHomePath(home, full, { directory: true })) continue;
      const storedHash = readWorkspaceJsonHash(full);
      if (storedHash && storedHash.toLowerCase() === wsHash.toLowerCase()) {
        setProjectDirCache(cacheKey, full);
        return full;
      }
      if (!storedHash && !fallback) fallback = full;
    }
  } catch {
    return '';
  }
  if (fallback) setProjectDirCache(cacheKey, fallback);
  return fallback;
}

/**
 * 解析（必要时创建）工作区的项目记忆目录：<memory/projects>/<名称>-<哈希前 8 位>
 * 名称取 workspaceRoot 末级目录名，缺失时用 workspace；目录名一经创建不再随名称改变
 */
export function resolveProjectMemoryDir(workspaceHash, { workspaceRoot = '', name = '', create = false, tiangongHome } = {}) {
  const wsHash = normalizeHash(workspaceHash);
  if (!wsHash) return '';
  const opts = { tiangongHome };
  const existing = findProjectMemoryDir(wsHash, opts);
  const home = resolveTiangongHome(opts);
  if (existing) return !create || isManagedHomePath(home, join(existing, 'workspace.json')) ? existing : '';
  const rawName = String(name || '').trim() ||
    (workspaceRoot ? basename(String(workspaceRoot).replace(/[\\/]+$/, '')) : '');
  const dirName = `${sanitizeProjectDirName(rawName)}-${wsHash.slice(0, PROJECT_DIR_HASH_CHARS)}`;
  const full = join(getProjectsMemoryRoot(opts), dirName);
  if (!isManagedHomePath(home, join(full, 'workspace.json'))) return '';
  if (create) {
    try {
      mkdirSync(full, { recursive: true });
      setProjectDirCache(`${getProjectsMemoryRoot(opts)}\u0000${wsHash}`, full);
    } catch {
      return '';
    }
  }
  return full;
}

/**
 * 列出全部项目记忆目录（只读，Fail-Open）
 */
export function listProjectMemoryDirs(opts) {
  const root = getProjectsMemoryRoot(opts);
  try {
    if (!existsSync(root) || !isManagedHomePath(resolveTiangongHome(opts), root, { directory: true })) return [];
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
}

/**
 * 清空项目目录解析缓存（供单元测试隔离）
 */
export function clearProjectDirCache() {
  projectDirCache.clear();
}
