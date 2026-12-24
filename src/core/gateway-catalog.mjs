// 来源适配仅提供候选目录，不能授予派工权限。只请求宿主已配置的本机只读目录。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { sourceDigest } from './model-account.mjs';

const run = promisify(execFile);
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const idPattern = /^[\w.-]+(?:\/[\w.+-]+)*(?:\:[\w-]+)?$/;
export const cleanId = value => typeof value === 'string' && value.length <= 128 && idPattern.test(value) &&
  !['pro', 'flash', 'flash_lite', 'inherit', '__proto__', 'constructor', 'prototype'].includes(value) && !detectCredentialLabel(value) ? value : '';

export function parseModelList(rows) {
  const models = new Map();
  if (!Array.isArray(rows)) return [];
  for (const row of rows) {
    if (!row || row.disabled || row.enabled === false || row.available === false || row.isImageModel || row.type === 'image') continue;
    const full = cleanId(typeof row === 'string' ? row : row.modelId ?? row.id ?? (typeof row.name === 'string' ? row.name.replace(/^models\//, '') : ''));
    if (!full || (full.includes(':') && !efforts.has(full.split(':')[1]))) continue;
    const [id, effort] = full.split(':');
    const raw = row.displayName || row.label || id;
    const label = typeof raw === 'string' && raw.length <= 128 && !/[<>\x00-\x1f]|:\/\//.test(raw) ? redactCredentialText(raw).trim() : id;
    if (!models.has(id) && models.size >= 256) continue;
    const model = models.get(id) || { id, label: label || id, efforts: [] };
    for (const value of effort ? [effort] : Array.isArray(row.efforts) ? row.efforts : []) {
      if (efforts.has(value) && !model.efforts.includes(value)) model.efforts.push(value);
    }
    models.set(id, model);
  }
  return [...models.values()];
}

export function parseMagpieModels(output) {
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const row = /^\s*([\w.-]+\/[\w.+/-]+)\s{2,}(.{1,100}?)(?:\s{2,}([a-z]+(?:\/[a-z]+)*))?\s*$/.exec(line);
    if (row && !/[<>\x00-\x1f]|:\/\//.test(row[2])) rows.push({ id: row[1], label: row[2], efforts: (row[3] || '').split('/') });
  }
  return parseModelList(rows);
}

async function magpie(args) {
  const exe = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'magpie', 'magpie.com') : 'magpie';
  return (await run(exe, args, { timeout: 12000, windowsHide: true, maxBuffer: 512 * 1024, cwd: homedir() })).stdout;
}

export const previewSourceLabel = 'Magpie';
export const isExternalGeneration = name => /\b(?:codex|deepseek|magpie)\b/i.test(name || '');

export async function previewGatewayModels() {
  return parseMagpieModels(await magpie(['models', 'antigravity']));
}

export function localCatalogUrl(models) {
  if (Array.isArray(models.list)) return '';
  const url = models.listSource;
  return typeof url === 'string' && /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/v1\/models(?:\?format=antigravity)?$/.test(url) ? url : '';
}

async function readDesktop(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok || !response.body) throw new Error('桌面目录不可用');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1048576) throw new Error('桌面目录过大');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return parseModelList(data.list ?? data.data ?? data.models);
}

async function discover(state) {
  // 三个只读请求共用桥接的 15 秒预算；供应商目录只有在确认接入后才采用。
  const supplement = state.localList.endsWith('?format=antigravity') && !state.managed;
  const [desktop, status, models] = await Promise.all([
    readDesktop(state.localList).catch(() => null),
    supplement ? magpie(['antigravity']).catch(() => '') : '',
    supplement ? previewGatewayModels().catch(() => []) : []
  ]);
  if (models.length && /^\s*Antigravity\s+magpie\//m.test(status)) return { models, desktop, source: 'magpie' };
  if (!desktop?.length) throw new Error('网关未返回可用模型');
  return { models: desktop, desktop, source: 'gateway' };
}

const cache = new Map();
const keyFor = state => sourceDigest([state.sourceId, state.localList, state.managed]);
export function refreshGatewayCatalog(state, readCurrent) {
  if (!state?.localList) return;
  const key = keyFor(state);
  const previous = cache.get(key);
  if (previous?.pending) return previous.pending;
  const entry = { ...previous };
  entry.pending = discover(state).then(result => {
    if (keyFor(readCurrent()) !== key) {
      if (cache.get(key) === entry) cache.delete(key);
      return;
    }
    Object.assign(entry, result, { fetchedAt: Date.now(), failedAt: 0 });
  }, () => { entry.failedAt = Date.now(); }).finally(() => { delete entry.pending; });
  if (cache.size >= 32 && !previous) cache.delete(cache.keys().next().value);
  cache.set(key, entry);
  return entry.pending;
}

export function gatewayCatalog(state, readCurrent) {
  const hit = cache.get(keyFor(state));
  if (readCurrent && state.localList && (!hit || (hit.failedAt ? Date.now() - hit.failedAt > 10000 : Date.now() - hit.fetchedAt > 60000))) void refreshGatewayCatalog(state, readCurrent);
  const bound = Object.values(state.tiers).filter(ids => ids.length === 1).flat();
  const models = hit?.models ?? (state.inline?.length ? state.inline : parseModelList([state.defaultId, ...bound]));
  const desktop = hit?.desktop ?? state.inline;
  return { sourceId: state.sourceId, sourceLabel: hit?.source === 'magpie' ? previewSourceLabel : state.managed ? '受管网关' : '网关', models: structuredClone(models),
    effortLabels: { none: '关闭', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' },
    source: hit?.source || 'gateway', fetchedAt: hit?.fetchedAt || 0,
    gateway: { defaultId: state.defaultId, bound: [...new Set(bound)],
      desktop: desktop?.flatMap(m => [m.id, ...m.efforts.map(e => `${m.id}:${e}`)]) ?? null,
      stale: Boolean(hit?.failedAt && hit.models), failed: Boolean(hit?.failedAt),
      configuredOnly: !state.localList && !state.inline?.length } };
}
