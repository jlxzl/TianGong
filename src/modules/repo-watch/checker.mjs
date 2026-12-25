/**
 * 天工（TianGong）参考对标仓库增量拉取与降噪过滤引擎
 * - 零第三方运行时依赖（Node 22+ 原生 fetch）
 * - 内存态读取 GITHUB_TOKEN / GH_TOKEN 或 gh auth token，绝不落盘或打印凭据
 * - 支持 tracked_paths 白名单 + exclude_paths 黑名单 + Releases 增量 + 250 commits Compare 降级
 */

import { execFileSync } from 'node:child_process';
import { auditDisplayText } from '../../core/audit-display.mjs';

const GITHUB_API_BASE = 'https://api.github.com';
const MAX_PATCH_CHARS_PER_FILE = 4500;
const MAX_COMMITS_IN_REPORT = 20;
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const HEADER_KEY_RE = /^[A-Za-z0-9-]+$/;

function escapeCurlConfigVal(raw) {
  const s = String(raw ?? '');
  if (/[\r\n\0]/.test(s)) {
    throw new Error('curl 配置参数包含非法控制字符');
  }
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function validateProxyUrl(rawProxy) {
  const s = String(rawProxy || '').trim();
  if (!s) return null;
  if (/[\r\n\0\\"]/.test(s)) {
    throw new Error('代理地址包含非法字符');
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`代理地址格式无效：${s}`);
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`不支持的代理协议：${parsed.protocol}`);
  }
  return parsed.toString();
}

let cachedGhToken;

export function resolveGitHubToken(opts = {}) {
  if (opts.token !== undefined) return String(opts.token || '').trim() || null;
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const val = String(process.env[key] || '').trim();
    if (val) return val;
  }
  if (cachedGhToken !== undefined) return cachedGhToken;
  try {
    const out = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
    cachedGhToken = out || null;
  } catch {
    cachedGhToken = null;
  }
  return cachedGhToken;
}

export function resolveProxyUrl(explicitProxy) {
  if (explicitProxy !== undefined) {
    return String(explicitProxy || '').trim() || null;
  }
  for (const key of ['TIANGONG_UPSTREAM_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const val = String(process.env[key] || '').trim();
    if (val) return val;
  }
  return null;
}

function matchSinglePattern(normPath, rawPattern) {
  const p = String(rawPattern || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p) return false;
  if (p.endsWith('/')) {
    return normPath.startsWith(p);
  }
  return normPath === p || normPath.startsWith(`${p}/`);
}

/**
 * 先按 exclude_paths 排除噪音，再按 tracked_paths（空数组表示看整仓）保留目标路径
 */
export function matchesWatchPaths(filePath, trackedPaths = [], excludePaths = []) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  for (const ex of excludePaths) {
    if (matchSinglePattern(norm, ex)) return false;
  }
  if (!Array.isArray(trackedPaths) || trackedPaths.length === 0) {
    return true;
  }
  return trackedPaths.some((tp) => matchSinglePattern(norm, tp));
}

function fetchViaCurlProxy(url, headers, proxy, timeoutMs) {
  const safeProxy = validateProxyUrl(proxy);
  if (!safeProxy) throw new Error('代理地址为空');
  const parsedUrl = new URL(url);
  if (parsedUrl.origin !== GITHUB_API_BASE) {
    throw new Error(`拒绝向非 GitHub API 源发送凭据请求：${parsedUrl.origin}`);
  }

  const cfgLines = [
    `url = "${escapeCurlConfigVal(parsedUrl.toString())}"`,
    `proxy = "${escapeCurlConfigVal(safeProxy)}"`,
    `max-time = ${Math.max(5, Math.ceil(timeoutMs / 1000))}`,
    'silent',
    'show-error',
    'write-out = "\\n__TG_HTTP_STATUS__:%{http_code}"'
  ];
  for (const [k, v] of Object.entries(headers)) {
    if (!HEADER_KEY_RE.test(k)) throw new Error(`非法 HTTP Header 键名：${k}`);
    cfgLines.push(`header = "${k}: ${escapeCurlConfigVal(v)}"`);
  }
  const out = execFileSync('curl', ['-q', '-K', '-'], {
    input: cfgLines.join('\n') + '\n',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs + 3000
  });
  const marker = '\n__TG_HTTP_STATUS__:';
  const idx = out.lastIndexOf(marker);
  if (idx === -1) throw new Error('代理请求响应格式异常');
  const body = out.slice(0, idx);
  const status = Number(out.slice(idx + marker.length).trim());
  return { status, body };
}

export async function githubGetJson(apiPath, opts = {}) {
  const pathStr = String(apiPath || '');
  if (!pathStr.startsWith('/') || pathStr.startsWith('//') || /[\r\n\0\\"]/.test(pathStr)) {
    throw new Error(`无效 GitHub API 路径：${auditDisplayText(pathStr, { singleLine: true })}`);
  }
  const url = `${GITHUB_API_BASE}${pathStr}`;
  const token = resolveGitHubToken(opts);
  const rawProxy = resolveProxyUrl(opts.proxy);
  const proxy = rawProxy ? validateProxyUrl(rawProxy) : null;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'tiangong-repo-watch',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resp = await fetchImpl(url, {
        headers,
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
      });
      const text = await resp.text();
      if (!resp.ok) {
        const err = new Error(`GitHub API HTTP ${resp.status} (${apiPath}): ${text.slice(0, 240)}`);
        err.status = resp.status;
        if ([401, 403, 404, 422].includes(resp.status)) throw err;
        lastErr = err;
        continue;
      }
      return JSON.parse(text);
    } catch (err) {
      if (err?.status && [401, 403, 404, 422].includes(err.status)) throw err;
      lastErr = err;
      if (proxy && !opts.fetchImpl) {
        try {
          const proxied = fetchViaCurlProxy(url, headers, proxy, timeoutMs);
          if (proxied.status >= 200 && proxied.status < 300) {
            return JSON.parse(proxied.body);
          }
          const httpErr = new Error(`GitHub API HTTP ${proxied.status} (${apiPath}): ${proxied.body.slice(0, 240)}`);
          httpErr.status = proxied.status;
          if ([401, 403, 404, 422].includes(proxied.status)) throw httpErr;
          lastErr = httpErr;
        } catch (proxyErr) {
          if (proxyErr?.status && [401, 403, 404, 422].includes(proxyErr.status)) throw proxyErr;
          lastErr = proxyErr;
        }
      }
    }
  }
  throw new Error(`访问 GitHub API 失败 (${apiPath}): ${lastErr?.message || String(lastErr)}`);
}

export async function fetchRepoHead(repo, branch = '', opts = {}) {
  let resolvedBranch = String(branch || '').trim();
  if (!resolvedBranch) {
    const repoMeta = await githubGetJson(`/repos/${repo}`, opts);
    resolvedBranch = String(repoMeta?.default_branch || 'main');
  }
  const branchData = await githubGetJson(`/repos/${repo}/branches/${encodeURIComponent(resolvedBranch)}`, opts);
  const sha = String(branchData?.commit?.sha || '').trim().toLowerCase();
  const date = String(
    branchData?.commit?.commit?.committer?.date ||
    branchData?.commit?.commit?.author?.date ||
    ''
  ).trim();
  if (!sha) {
    throw new Error(`无法获取 ${repo}@${resolvedBranch} 的 HEAD SHA`);
  }
  return { branch: resolvedBranch, sha, date };
}

async function fetchRecentReleases(repo, baseDate, opts) {
  try {
    const releases = await githubGetJson(`/repos/${repo}/releases?per_page=5`, opts);
    if (!Array.isArray(releases)) return { releases: [], error: '' };
    const baseMs = baseDate ? Date.parse(baseDate) : NaN;
    const filtered = releases
      .filter((r) => !r?.draft)
      .filter((r) => {
        if (!Number.isFinite(baseMs)) return true;
        const pubMs = Date.parse(r.published_at || r.created_at || '');
        return Number.isFinite(pubMs) && pubMs > baseMs;
      })
      .map((r) => ({
        tag: String(r.tag_name || ''),
        name: String(r.name || r.tag_name || ''),
        publishedAt: String(r.published_at || r.created_at || ''),
        body: String(r.body || '').slice(0, 1200)
      }));
    return { releases: filtered, error: '' };
  } catch (err) {
    return { releases: [], error: auditDisplayText(err?.message || String(err), { singleLine: true }) };
  }
}

/**
 * 批量巡检参考仓库增量（复用分支与 Compare 缓存减少 API 请求）
 */
export async function checkWatchedRepos(entries, opts = {}) {
  const includeDiff = Boolean(opts.includeDiff);
  const branchCache = new Map();
  const compareCache = new Map();
  const releaseCache = new Map();
  const results = [];

  for (const item of entries) {
    const { repo, branch, base_sha: baseSha, base_date: baseDate } = item;
    try {
      const bKey = `${repo}#${branch}`;
      if (!branchCache.has(bKey)) {
        branchCache.set(bKey, await fetchRepoHead(repo, branch, opts));
      }
      const head = branchCache.get(bKey);

      if (baseSha && head.sha === baseSha) {
        results.push({
          id: item.id,
          repo,
          branch: head.branch,
          kind: item.kind,
          scope: item.scope,
          status: 'up_to_date',
          baseSha,
          headSha: head.sha,
          headDate: head.date,
          aheadBy: 0,
          matchedFiles: [],
          commits: [],
          newReleases: [],
          watchFocus: item.watch_focus,
          adopted: item.adopted,
          originNote: item.origin_note,
          readOnly: Boolean(item.readOnly),
          sourceManifest: item.sourceManifest || ''
        });
        continue;
      }

      const relKey = `${repo}#${baseDate || ''}`;
      if (!releaseCache.has(relKey)) {
        releaseCache.set(relKey, await fetchRecentReleases(repo, baseDate, opts));
      }
      const relRes = releaseCache.get(relKey);
      const newReleases = relRes.releases;
      const releasesError = relRes.error;

      let commits = [];
      let changedFiles = [];
      let aheadBy = 0;
      let truncatedCompare = false;

      if (baseSha) {
        const cKey = `${repo}#${baseSha}...${head.branch}`;
        if (!compareCache.has(cKey)) {
          try {
            const cmp = await githubGetJson(`/repos/${repo}/compare/${baseSha}...${encodeURIComponent(head.branch)}`, opts);
            compareCache.set(cKey, { ok: true, data: cmp });
          } catch (cmpErr) {
            compareCache.set(cKey, { ok: false, error: cmpErr });
          }
        }
        const cached = compareCache.get(cKey);
        if (cached.ok && cached.data) {
          aheadBy = Number(cached.data.ahead_by || (cached.data.commits || []).length || 0);
          changedFiles = Array.isArray(cached.data.files) ? cached.data.files : [];
          // GitHub Compare API 单次最多返回 250 commits 或 300 files，触及任一上限均标为截断
          truncatedCompare = aheadBy >= 250 || changedFiles.length >= 300;
          commits = (cached.data.commits || []).slice(-MAX_COMMITS_IN_REPORT).map((c) => ({
            sha: String(c.sha || '').slice(0, 10),
            date: String(c.commit?.committer?.date || c.commit?.author?.date || ''),
            message: String(c.commit?.message || '').split(/\r?\n/)[0]
          }));
        } else {
          // Compare 不可用（例如历史强推或跨度过大）平滑降级为最近 commits
          truncatedCompare = true;
          const recent = await githubGetJson(`/repos/${repo}/commits?sha=${encodeURIComponent(head.branch)}&per_page=${MAX_COMMITS_IN_REPORT}`, opts);
          commits = (Array.isArray(recent) ? recent : []).map((c) => ({
            sha: String(c.sha || '').slice(0, 10),
            date: String(c.commit?.committer?.date || c.commit?.author?.date || ''),
            message: String(c.commit?.message || '').split(/\r?\n/)[0]
          }));
          aheadBy = commits.length;
        }
      } else {
        // 未记录 base_sha 时拉取最近提交作为基线预览
        truncatedCompare = true;
        const recent = await githubGetJson(`/repos/${repo}/commits?sha=${encodeURIComponent(head.branch)}&per_page=10`, opts);
        commits = (Array.isArray(recent) ? recent : []).map((c) => ({
          sha: String(c.sha || '').slice(0, 10),
          date: String(c.commit?.committer?.date || c.commit?.author?.date || ''),
          message: String(c.commit?.message || '').split(/\r?\n/)[0]
        }));
        aheadBy = commits.length;
      }

      const matchedFiles = changedFiles
        .filter((f) => matchesWatchPaths(f.filename, item.tracked_paths, item.exclude_paths))
        .map((f) => ({
          filename: String(f.filename || ''),
          status: String(f.status || 'modified'),
          additions: Number(f.additions || 0),
          deletions: Number(f.deletions || 0),
          ...(includeDiff && typeof f.patch === 'string'
            ? {
                patch: f.patch.length > MAX_PATCH_CHARS_PER_FILE
                  ? `${f.patch.slice(0, MAX_PATCH_CHARS_PER_FILE)}\n... (patch 已截断，共 ${f.patch.length} 字符)`
                  : f.patch
              }
            : {})
        }));

      const hasRelevant = matchedFiles.length > 0 || newReleases.length > 0 || truncatedCompare;
      results.push({
        id: item.id,
        repo,
        branch: head.branch,
        kind: item.kind,
        scope: item.scope,
        status: hasRelevant ? 'has_updates' : 'no_relevant_changes',
        baseSha,
        headSha: head.sha,
        headDate: head.date,
        aheadBy,
        totalChangedFiles: changedFiles.length,
        truncatedCompare,
        matchedFiles,
        commits,
        newReleases,
        ...(releasesError ? { releasesError } : {}),
        watchFocus: item.watch_focus,
        adopted: item.adopted,
        originNote: item.origin_note,
        readOnly: Boolean(item.readOnly),
        sourceManifest: item.sourceManifest || ''
      });
    } catch (err) {
      results.push({
        id: item.id,
        repo,
        branch,
        kind: item.kind,
        scope: item.scope,
        status: 'error',
        baseSha,
        error: auditDisplayText(err?.message || String(err), { singleLine: true }),
        watchFocus: item.watch_focus,
        adopted: item.adopted,
        readOnly: Boolean(item.readOnly),
        sourceManifest: item.sourceManifest || ''
      });
    }
  }

  const summary = {
    total: results.length,
    hasUpdates: results.filter((r) => r.status === 'has_updates').length,
    noRelevantChanges: results.filter((r) => r.status === 'no_relevant_changes').length,
    upToDate: results.filter((r) => r.status === 'up_to_date').length,
    errors: results.filter((r) => r.status === 'error').length
  };

  return { results, summary };
}

/**
 * 将检查结果格式化为供人与 AI 价值研判阅读的紧凑 Markdown 简报
 */
export function formatWatchReport(report, { includeDiff = false } = {}) {
  const { results = [], summary = {} } = report || {};
  if (results.length === 0) {
    return '当前范围尚未登记任何参考对标仓库（仅在需要长期跟踪时使用 add 手动登记）。';
  }

  const lines = [
    `# 参考对标仓库增量巡检报告（共 ${summary.total || 0} 项：有实质更新 ${summary.hasUpdates || 0} / 无关注路径变化 ${summary.noRelevantChanges || 0} / 已是最新 ${summary.upToDate || 0} / 失败 ${summary.errors || 0}）`,
    ''
  ];

  for (const r of results) {
    const scopeTag = `[${r.scope}/${r.kind}]`;
    const baseShort = r.baseSha ? r.baseSha.slice(0, 10) : '未建基线';
    const headShort = r.headSha ? r.headSha.slice(0, 10) : '?';

    if (r.status === 'up_to_date') {
      lines.push(`- [最新] ${scopeTag} **${r.id}** (${r.repo}@${baseShort})`);
      continue;
    }
    if (r.status === 'no_relevant_changes') {
      const relWarn = r.releasesError ? `；注意 Releases 查询失败：${auditDisplayText(r.releasesError, { singleLine: true })}` : '';
      lines.push(`- [无关注变化] ${scopeTag} **${r.id}** (${r.repo} ${baseShort}..${headShort}，共变 ${r.totalChangedFiles} 文件，均已过滤${relWarn})`);
      continue;
    }
    if (r.status === 'error') {
      lines.push(`- [查询失败] ${scopeTag} **${r.id}** (${r.repo})：${r.error}`);
      continue;
    }

    lines.push(`## [有更新] ${scopeTag} ${r.id} <- \`${r.repo}\``);
    lines.push(`- 节点：\`${baseShort}\` -> \`${headShort}\` (${auditDisplayText(r.headDate || '未知时间', { singleLine: true })}，+${r.aheadBy} commits${r.truncatedCompare ? '，跨度较大已降级展示近期提交' : ''})`);
    if (r.watchFocus) lines.push(`- 对标关注点：${auditDisplayText(r.watchFocus, { singleLine: true })}`);
    if (r.adopted?.length) lines.push(`- 已借鉴落地（勿重复推荐）：${r.adopted.map((x) => auditDisplayText(x, { singleLine: true })).join('；')}`);
    if (r.originNote) lines.push(`- 来源备注：${auditDisplayText(r.originNote, { singleLine: true })}`);
    if (r.releasesError) lines.push(`- Releases 查询提示：${auditDisplayText(r.releasesError, { singleLine: true })}`);

    if (r.newReleases?.length) {
      lines.push('- 新增发版（Releases）：');
      for (const rel of r.newReleases) {
        const safeTag = auditDisplayText(rel.tag, { singleLine: true });
        const safeName = auditDisplayText(rel.name, { singleLine: true });
        const safePub = auditDisplayText(rel.publishedAt, { singleLine: true });
        lines.push(`  - \`${safeTag}\` ${safeName} (${safePub})`);
        if (rel.body) {
          lines.push(`    摘要：${auditDisplayText(rel.body, { singleLine: true, maxChars: 240 })}`);
        }
      }
    }

    if (r.commits?.length) {
      lines.push('- 近期提交摘要：');
      for (const c of r.commits) {
        lines.push(`  - \`${auditDisplayText(c.sha, { singleLine: true })}\` ${auditDisplayText(c.message, { singleLine: true, maxChars: 140 })}`);
      }
    }

    if (r.matchedFiles?.length) {
      lines.push(`- 命中关注文件（${r.matchedFiles.length} 个）：`);
      for (const f of r.matchedFiles.slice(0, 25)) {
        const safeStatus = auditDisplayText(f.status, { singleLine: true });
        const safeName = auditDisplayText(f.filename, { singleLine: true });
        lines.push(`  - ${safeStatus}: \`${safeName}\` (+${f.additions}/-${f.deletions})`);
        if (includeDiff && f.patch) {
          const safePatch = auditDisplayText(f.patch, { singleLine: false });
          const fence = safePatch.includes('```') ? '~~~~' : '```';
          lines.push(`${fence}diff`, safePatch, fence);
        }
      }
      if (r.matchedFiles.length > 25) {
        lines.push(`  - ... 其余 ${r.matchedFiles.length - 25} 个命中文件已略`);
      }
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}
