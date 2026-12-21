/**
 * 常驻规则补丁的文件边界。提案只选目标种类，路径、初始模板和追加内容由服务端生成。
 * 宿主与项目手写规则只读。即使指定了立即生效，也不放宽路径、原始字节与权限检查。
 */
import { createHash, randomBytes } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { requireCredentialFree } from './checked-json.mjs';
import { REDACTED_MARK_PREFIX, redactSensitiveText } from './privacy-redact.mjs';
import { getHostUserRulesPath, getTiangongRulesPath } from './resident-rule-link.mjs';
import {
  AGENTS_RULE_REL, MAX_HOST_RULE_BYTES, MAX_PROJECT_RULE_BYTES, readRuleFile, residentPathKey
} from './rule-file.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { assertManagedFile, resolveTiangongHomeForData, unsafeMemoryPath, unsafeToBackupBytes } from './tiangong-home.mjs';
import { workspaceHash } from './workspace-key.mjs';

export const PATCH_NOTICE = Object.freeze({
  global: '仅写入天工全局规则。首次启用还需在「接入天工常驻规则」确认引用。',
  project: '仅写入天工专用的项目常驻规则片段。不会修改手写规则或自动操作 Git。',
  project_suggestion: '仅提供项目手写规则修订建议，批准后也不修改文件。',
  host: '仅提供宿主手写规则修订建议，批准后也不修改文件。',
  plugin: '仅导出结构化开发待办（记录发现时的插件版本），不会修改插件文件。'
});

// 与 W1 接入模块生成的初始文件逐字节一致。仅凭文件名、标题或注释不能认领手写内容。
export const GLOBAL_TEMPLATE = [
  '# 天工常驻规则',
  '',
  '<!-- 由天工维护：升到常驻档（T4）的跨项目经验经审批后写在这里，你手写的规则请放在宿主自己的规则文件里。 -->',
  ''
].join('\n');
const PROJECT_TEMPLATE = '---\ntrigger: always_on\n---\n\n# 天工项目常驻规则\n';
const PROJECT_REL = '.agents/rules/tiangong.md';
const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff\u2028\u2029]|\p{Cs}/u;
const PRIVATE_PATH = /(?:\b[a-z]:[\\/]|[\\/](?:users|home)[\\/]|file:\/\/|conversation:\/\/|\\\\[^\\\s]+\\)/i;

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export class PatchError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export function check(ok, reason, message) {
  if (!ok) throw new PatchError(reason, message);
}

export function checkRepositoryText(text) {
  try {
    requireCredentialFree(text);
    if (UNSAFE_TEXT.test(text) || text.includes(REDACTED_MARK_PREFIX) || PRIVATE_PATH.test(text) ||
        redactSensitiveText(text) !== text) throw new Error();
  } catch {
    throw new PatchError('unsafe_content', '规则含疑似凭据、个人路径或不可安全展示的文本，已保留原件。');
  }
}
const checkText = checkRepositoryText;

const PLUGIN_VERSION_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function validateRulePatchDraft(draft) {
  try {
    check(draft && typeof draft === 'object' && !Array.isArray(draft) &&
      Object.keys(draft).every(k => ['target', 'text', 'memoryId', 'pluginVersion'].includes(k)) &&
      Object.hasOwn(draft, 'target') && Object.hasOwn(draft, 'text') &&
      typeof draft.target === 'string' && Object.hasOwn(PATCH_NOTICE, draft.target) &&
      typeof draft.text === 'string' && draft.text.trim() && Buffer.byteLength(draft.text) <= 8192,
    'invalid_draft', '规则补丁仅接受目标类别、非空规则正文（最多 8 KiB）与可选的记忆编号。');
    const { target, memoryId } = draft;
    check(memoryId === undefined || (['global', 'project'].includes(target) &&
      Number.isSafeInteger(memoryId) && memoryId > 0), 'invalid_memory', '只有天工受管规则能关联有效的记忆编号。');
    let pluginVersion = '';
    if (draft.pluginVersion !== undefined && draft.pluginVersion !== '') {
      check(
        target === 'plugin' &&
        typeof draft.pluginVersion === 'string' &&
        draft.pluginVersion.trim().length <= 32 &&
        PLUGIN_VERSION_RE.test(draft.pluginVersion.trim().replace(/^v/i, '')),
        'invalid_plugin_version',
        'pluginVersion 仅允许在插件开发待办中填写合法版本号（如 1.5.0）。'
      );
      pluginVersion = draft.pluginVersion.trim().replace(/^v/i, '');
    }
    checkText(draft.text);
    check(!draft.text.includes('@['), 'invalid_reference', '常驻补丁不能引入其他文件的引用。');
    const text = draft.text.trim().replace(/\r\n?/g, '\n');
    return {
      ok: true,
      value: {
        target,
        text,
        ...(memoryId ? { memoryId } : {}),
        ...(pluginVersion ? { pluginVersion } : {})
      }
    };
  } catch (err) {
    return { ok: false, reason: err instanceof PatchError ? err.message : '规则补丁参数无效。' };
  }
}

function checkPath(path) {
  check(typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}|^\/(?:dev|proc|sys)(?:\/|$)/.test(path) &&
    !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(path) && !unsafeMemoryPath(path),
  'unsafe_path', '规则路径无效或不可安全访问。');
}

export function guardFile(path) {
  checkPath(path);
  try {
    return requirePlainPath(path, { optional: true });
  } catch {
    throw new PatchError('unsafe_path', '规则路径存在链接、非普通文件或不可访问的目录。');
  }
}

function projectRoot(opts, expected) {
  const raw = opts.workspaceRoot;
  checkPath(raw);
  const root = resolve(raw);
  const key = residentPathKey(root);
  const blocked = [resolveTiangongHomeForData(opts), opts.dataDir, opts.appDataDir,
    opts.pluginRoot, opts.configRoot, process.env.CLAUDE_CONFIG_DIR].filter(Boolean).map(residentPathKey);
  check(parse(root).root !== root && !/(?:^|\/)\.(?:git|gemini|claude|tiangong|codex)(?:\/|$)/i.test(key) &&
    !blocked.some(base => key === base || key.startsWith(base + '/')) &&
    !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw) && !/[:]/.test(root.slice(parse(root).root.length)),
  'unsafe_project', '不能向宿主、内部数据目录或不明确的工作区写入规则。');
  try {
    requirePlainPath(root, { directory: true });
    // 审批绑定面板明确展示的实际目录，不根据仓库内可改的 .git 文件重定向目标。
    if (expected === workspaceHash(root, { collapseWorktree: false })) return root;
  } catch { /* 统一返回不暴露路径的错误 */ }
  throw new PatchError('workspace_mismatch', '当前工作区与提案不一致或无法确认其真实位置。');
}

export function destinations(target, proposalId, expected, opts) {
  let root = '', path, label;
  if (target === 'project' || target === 'project_suggestion') {
    root = projectRoot(opts, expected);
    label = target === 'project' ? PROJECT_REL : 'AGENTS.md';
    if (target === 'project_suggestion' && !guardFile(join(root, label)) && guardFile(join(root, AGENTS_RULE_REL))) {
      label = AGENTS_RULE_REL;
    }
    path = join(root, label);
  } else if (target === 'global') {
    label = 'rules/global.md';
    path = getTiangongRulesPath(opts);
  } else if (target === 'host') {
    label = 'AGENTS.md';
    path = getHostUserRulesPath(opts);
  } else {
    check(target === 'plugin', 'invalid_target', '未知的规则补丁目标。');
    label = 'development-todos/rule-patch-' + proposalId + '.md';
    path = join(resolveTiangongHomeForData(opts), 'development-todos', 'rule-patch-' + proposalId + '.md');
  }
  checkPath(path);
  const outputPath = target === 'plugin'
    ? path
    : ['global', 'project'].includes(target) ? path : '';
  if (outputPath) checkPath(outputPath);
  return { root, path, outputPath, label };
}

export function readPatchFile(path, limit = MAX_HOST_RULE_BYTES, strict = true) {
  guardFile(path);
  const file = readRuleFile(path, limit);
  if (!file.exists) return { text: '', hash: '' };
  check(file.buf && file.decoded?.ok && (!strict || Buffer.from(file.text).equals(file.buf)),
    'invalid_original', '规则原件不可读、过大或编码不受支持。受管文件只接受 UTF-8 无 BOM。');
  checkText(file.text);
  return { text: file.text, hash: digest(file.buf) };
}

// 生成真正的尾部追加 hunk。旧文件末行没有换行时，需要展示这一行的替换。
function appendDiff(label, source, next) {
  const lines = text => text ? text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n') : [];
  const prior = lines(source.text);
  const proposed = lines(next);
  const missingEol = source.text && !/[\r\n]$/.test(source.text);
  const common = prior.length - (missingEol ? 1 : 0);
  const start = Math.max(0, common - 3);
  const diff = [
    '--- ' + (source.hash ? 'a/' + label : '/dev/null'), '+++ b/' + label,
    '@@ -' + (prior.length ? start + 1 : 0) + ',' + (prior.length - start) +
      ' +' + (start + 1) + ',' + (proposed.length - start) + ' @@',
    ...prior.slice(start, common).map(line => ' ' + line),
    ...(missingEol ? ['-' + prior.at(-1), '\\ No newline at end of file'] : []),
    ...proposed.slice(common).map(line => '+' + line)
  ].join('\n') + '\n';
  check(Buffer.byteLength(diff) <= 48 * 1024, 'diff_too_large', '原文件上下文过大，无法完整展示差异。');
  checkText(diff);
  return diff;
}

export function buildPatch(draft, location, { proposalId = 0 } = {}) {
  const { target, text } = draft;
  const { path, label, outputPath } = location;
  const limit = target.startsWith('project') ? MAX_PROJECT_RULE_BYTES : MAX_HOST_RULE_BYTES;
  if (target === 'plugin') {
    check(!guardFile(outputPath), 'unmanaged_file', '开发待办位置已被占用。');
    const discoveredVersion = draft.pluginVersion ? `v${draft.pluginVersion}` : '未记录';
    const idLine = Number.isSafeInteger(proposalId) && proposalId > 0 ? `- 提案编号：#${proposalId}` : '';
    const output = [
      '# 天工插件开发待办',
      '',
      ...(idLine ? [idLine] : []),
      `- 发现时插件版本：${discoveredVersion}`,
      '- 落地说明：本文件为结构化插件开发待办，须在源码仓库核实并随正式版本发布。',
      '',
      '## 待办内容',
      '',
      text,
      ''
    ].join('\n');
    checkText(output);
    check(Buffer.byteLength(output) <= limit, 'too_large', '开发待办超出文件大小上限。');
    return {
      source: { text: '', hash: '' },
      output,
      diff: output,
      sourceHash: '',
      beforeHash: '',
      afterHash: digest(output)
    };
  }
  const source = readPatchFile(path, limit, path === outputPath);
  const template = target === 'global' ? GLOBAL_TEMPLATE : target === 'project' ? PROJECT_TEMPLATE : '';
  const base = source.hash ? source.text : template;
  const block = '- ' + text.replaceAll('\n', '\n  ') + '\n';
  check(!('\n' + base).includes('\n' + block), 'duplicate_rule', '目标文件已包含这条规则。');
  const next = base + (base && !base.endsWith('\n') ? '\n' : '') + block;
  checkText(next);
  const diff = appendDiff(label, source, next);
  const output = next;
  checkText(output);
  check(Buffer.byteLength(output) <= limit, 'too_large', '规则补丁超出文件大小上限。');
  return {
    source, output, diff, sourceHash: source.hash,
    beforeHash: outputPath === path ? source.hash : '', afterHash: digest(output)
  };
}

export function backupPath(plan, approvalHash, opts) {
  if (!plan.beforeHash) return '';
  return join(resolveTiangongHomeForData(opts), 'backups', 'rule-patches', plan.proposalId + '-' + approvalHash + '.md');
}

// 首次创建用同目录、已写完并同步的暂存件排他发布。先到的同名文件绝不能被改名覆盖。
function createExclusive(path, text, beforeReplace) {
  guardFile(path);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomBytes(16).toString('hex') + '.tmp';
  guardFile(tmp);
  let created;
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true });
    created = requirePlainPath(tmp);
    check(readPatchFile(tmp).hash === digest(text), 'file_changed', '暂存文件不一致，已中止写入。');
    beforeReplace();
    linkSync(tmp, path);
  } finally {
    try {
      // link 成功时暂存件和新文件短暂共享 inode，核对文件身份后只移除暂存名。
      requirePlainPath(dirname(tmp), { directory: true });
      const st = lstatSync(tmp);
      if (created && st.isFile() && st.dev === created.dev && st.ino === created.ino) unlinkSync(tmp);
    } catch { /* 清理受阻时保留暂存件，后续操作按链接拒绝写入 */ }
  }
}

export function backupOriginal(plan, approvalHash, text, opts) {
  const path = backupPath(plan, approvalHash, opts);
  if (!path) return;
  check(!unsafeToBackupBytes(Buffer.from(text)), 'unsafe_backup', '原件未通过备份安全检查。');
  const exists = guardFile(path);
  assertManagedFile(resolveTiangongHomeForData(opts), path);
  if (!exists) createExclusive(path, text, () => guardFile(path));
  check(readPatchFile(path).hash === plan.beforeHash, 'backup_changed', '规则备份不一致，已中止操作。');
}

export function changeFile(path, expected, next, recheck) {
  const verify = () => {
    recheck();
    // 最后一次热缓存检查后只核对原件字节，耗时的整篇卫生检查在生成补丁时已经完成。
    const current = readRuleFile(path);
    check(expected ? current.buf && digest(current.buf) === expected : !current.exists,
      'file_changed', '原件已变化，已保留当前文件。');
  };
  guardFile(path);
  if (next === null) {
    verify();
    unlinkSync(path);
  } else if (!expected) {
    createExclusive(path, next, verify);
  } else {
    atomicWriteFileSync(path, next, { beforeReplace: verify });
  }
}
