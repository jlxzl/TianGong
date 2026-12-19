/**
 * 演进专用工作区受管 proposals.json 的精准豁免与 CLI 失败回执核验
 * - 严禁导入 evolution-store.mjs 或打开 evolution.db（严格遵守 Hook 红线）
 * - confirmedProposalPath：仅认领提交成功且原件指纹未变的已提交提案
 * - readActiveEvolveAttachment / activeEvolveProposalPath：仅在「天工演进」专用项目中，
 *   且当前会话未进入终态（无 ::evolveSubmitted、::evolveAttached 处于 active && !closed）时认领绑定回合的受管 proposals.json
 * - readBlockedEvolveAttachment / blockedEvolveProposalPath：仅采信由 evolution-cli import-proposals 真实落盘的
 *   ::evolveImportFailed 失败回执，并与当前磁盘 proposals.json 的原件指纹（dev/ino/birth/mtime + 原始字节）逐字节比对；
 *   任何失败后的文件改写都会立即使指纹失效，无需解析终端命令文本或路径别名
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { EVOLVE_RUNS_DIRNAME } from './evolution-contract.mjs';
import { readEvolveProjectId } from './evolve-workspace.mjs';
import { isSafeConversationId, parseWorkspaceUri } from './insights-contract.mjs';
import { getStateKey } from './state.mjs';
import { digestManagedFile, readManagedRecord, resolveTiangongHomeForData } from './tiangong-home.mjs';

const MAX_PROPOSAL_BYTES = 8 * 1024 * 1024;
const SAFE_RUN_DIR_RE = /^[a-z0-9_-]{1,120}$/i;
const HEX64_RE = /^[a-f0-9]{64}$/i;
const BLOCKED_REPLY_RE = /(?:^|\s|[*_#>`【(\[])(?:BLOCKED|已停止执行)(?=$|\s|[*_`】)\]:：,，。!！;；/\\-])|(?:导入失败|未完成提案导入|导入被[^\r\n]{0,16}拦截)/;
const BLOCKED_NEGATED_RE = /(?:未发现|未出现|没有|无|非|不是|并非|已修复|已解决|已解除|解除|摆脱|告别)\s*(?:任何|此前的?|之前的?|原)?\s*(?:`?BLOCKED`?|已停止执行|导入失败|未完成提案导入)/;

function digestDirectoryIdentity(dirPath) {
  const st = lstatSync(dirPath);
  return createHash('sha256').update(JSON.stringify([st.dev, st.ino, st.birthtimeMs])).digest('hex');
}

function isSafeDirName(name) {
  return typeof name === 'string' && SAFE_RUN_DIR_RE.test(name);
}

function readVerifiedAttachmentState(conversationId, projectId, ctx) {
  if (!projectId || !conversationId || !isSafeConversationId(conversationId)) return null;
  const project = readEvolveProjectId(ctx);
  if (!project.ok || !project.projectId || project.projectId !== projectId) return null;
  // 一旦存在已提交回执（含提交后被篡改导致 confirmedProposalPath 返回空串的情况），禁止回退豁免
  if (getStateKey(conversationId + '::evolveSubmitted', ctx)) return null;
  const item = getStateKey(conversationId + '::evolveAttached', ctx);
  if (!item || item.active !== true || item.closed === true ||
      item.conversationId !== conversationId || item.projectId !== projectId ||
      !Number.isSafeInteger(item.runId) || item.runId < 1 ||
      !isSafeDirName(item.dir?.name) || typeof item.dir?.identity !== 'string' || !item.dir.identity) {
    return null;
  }
  return item;
}

/** 精确比对轨迹中的写入路径是否为本轮唯一受管的 proposals.json。 */
export function isProposalPathMatch(path, proposalPath, workspaceRoots = []) {
  if (!proposalPath) return false;
  const raw = String(path || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  if (!raw || raw.split('/').includes('..')) return false;
  // AG 文件工具的相对路径以专用项目根目录为基准，不依赖 Hook 进程的 cwd。
  const root = dirname(dirname(dirname(proposalPath)));
  if (!isAbsolute(raw) && Array.isArray(workspaceRoots) && workspaceRoots.some((hint) => {
    if (!hint) return false;
    const base = typeof hint === 'string' && /^file:\/\//i.test(hint) ? parseWorkspaceUri(hint).path : hint;
    return typeof base !== 'string' || !isAbsolute(base) || relative(root, base) !== '';
  })) return false;
  return !relative(proposalPath, resolve(root, raw));
}

/** 仅在专用项目的绑定会话内认领提交成功且仍未改变的产物。 */
export function confirmedProposalPath(conversationId, projectId, ctx) {
  if (!projectId || !conversationId) return '';
  try {
    const item = getStateKey(conversationId + '::evolveSubmitted', ctx);
    if (!item || item.conversationId !== conversationId || item.projectId !== projectId ||
        !Number.isSafeInteger(item.runId) || item.runId < 1 || !isSafeDirName(item.dir?.name)) return '';
    const home = resolveTiangongHomeForData(ctx);
    const dir = join(home, EVOLVE_RUNS_DIRNAME, item.dir.name);
    const file = join(dir, 'proposals.json');
    const { value, fingerprint } = readManagedRecord(home, file, { maxBytes: MAX_PROPOSAL_BYTES, allowBom: false });
    return value?.runId === item.runId && digestDirectoryIdentity(dir) === item.dir.identity &&
      fingerprint() === item.fingerprint ? file : '';
  } catch {
    return '';
  }
}

/**
 * 仅在已核实的「天工演进」专用项目中，且当前会话仍处于进行中（未提交、未关闭）时，
 * 返回绑定回合的受管 proposals.json 路径与 runId（仅依赖状态回执，绝不触碰 evolution.db）。
 */
export function readActiveEvolveAttachment(conversationId, projectId, ctx) {
  try {
    const item = readVerifiedAttachmentState(conversationId, projectId, ctx);
    if (!item) return null;
    const home = resolveTiangongHomeForData(ctx);
    const dir = join(home, EVOLVE_RUNS_DIRNAME, item.dir.name);
    const file = join(dir, 'proposals.json');
    if (digestDirectoryIdentity(dir) !== item.dir.identity) return null;
    const { value } = readManagedRecord(home, file, { maxBytes: MAX_PROPOSAL_BYTES, allowBom: false });
    return value?.runId === item.runId ? { file, runId: item.runId } : null;
  } catch {
    return null;
  }
}

export function activeEvolveProposalPath(conversationId, projectId, ctx) {
  return readActiveEvolveAttachment(conversationId, projectId, ctx)?.file || '';
}

/**
 * 核验 CLI 真实落盘的 ::evolveImportFailed 失败回执，并与当前磁盘 proposals.json 原件指纹逐字节比对。
 * 若失败后文件被任意改写或替换，指纹立即失配并返回 null。
 */
export function readBlockedEvolveAttachment(conversationId, projectId, ctx, { expectedRunId = null } = {}) {
  try {
    const attached = readVerifiedAttachmentState(conversationId, projectId, ctx);
    if (!attached) return null;
    if (Number.isSafeInteger(expectedRunId) && expectedRunId >= 1 && attached.runId !== expectedRunId) {
      return null;
    }
    const failed = getStateKey(conversationId + '::evolveImportFailed', ctx);
    if (!failed || failed.active !== true || failed.cleared === true ||
        failed.conversationId !== conversationId || failed.projectId !== projectId ||
        failed.runId !== attached.runId ||
        failed.dir?.name !== attached.dir.name || failed.dir?.identity !== attached.dir.identity ||
        typeof failed.fingerprint !== 'string' || !HEX64_RE.test(failed.fingerprint)) {
      return null;
    }
    const home = resolveTiangongHomeForData(ctx);
    const dir = join(home, EVOLVE_RUNS_DIRNAME, failed.dir.name);
    const file = join(dir, 'proposals.json');
    if (digestDirectoryIdentity(dir) !== failed.dir.identity) return null;
    const currentFingerprint = digestManagedFile(home, file, { maxBytes: MAX_PROPOSAL_BYTES });
    if (!currentFingerprint || currentFingerprint !== failed.fingerprint) return null;
    return {
      file,
      runId: failed.runId,
      reason: String(failed.reason || 'report_unavailable'),
      ts: Number.isFinite(failed.ts) ? failed.ts : 0
    };
  } catch {
    return null;
  }
}

export function blockedEvolveProposalPath(conversationId, projectId, ctx, opts) {
  return readBlockedEvolveAttachment(conversationId, projectId, ctx, opts)?.file || '';
}

/**
 * 判断本回合最后一条非系统条目是否为无工具调用、未截断且明确回报阻塞/导入失败的模型终态回复。
 */
export function hasBlockedFinalReply(entries, { requireCleanTurn = false } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return false;
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const turnEntries = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  if (!turnEntries.length) return false;
  if (requireCleanTurn && turnEntries.some((e) =>
    e?.type === 'TRANSCRIPT_GAP' ||
    (Array.isArray(e?.truncated_fields) && e.truncated_fields.length > 0)
  )) {
    return false;
  }
  let lastIdx = turnEntries.length - 1;
  while (lastIdx >= 0 && String(turnEntries[lastIdx]?.type || '').toUpperCase() === 'SYSTEM_MESSAGE') {
    lastIdx -= 1;
  }
  if (lastIdx < 0) return false;
  const last = turnEntries[lastIdx];
  if (String(last?.type || '').toUpperCase() !== 'PLANNER_RESPONSE') return false;
  const calls = Array.isArray(last.tool_calls) ? last.tool_calls
    : (Array.isArray(last.toolCalls) ? last.toolCalls : []);
  if (calls.length > 0) return false;
  if (Array.isArray(last.truncated_fields) && last.truncated_fields.includes('content')) return false;
  const text = String(last.content || '').trim();
  if (!text) return false;
  return text.split(/\r?\n/).some((line) => BLOCKED_REPLY_RE.test(line) && !BLOCKED_NEGATED_RE.test(line));
}
