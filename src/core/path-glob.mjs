/**
 * 天工（TianGong）通用相对路径 Glob 匹配引擎
 * 零第三方依赖、线性/记忆化防 ReDoS，供仓库卫生审计与记忆路径直击召回共用
 */

/**
 * 统一路径分隔符为正斜杠并剥离前导 ./
 */
export function normalizeSlashes(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
}

/**
 * 单段通配符匹配（支持 * 与 ?），双指针回溯零正则开销
 */
export function matchSegmentWildcard(pat, text) {
  let pi = 0;
  let ti = 0;
  let star = -1;
  let mark = 0;
  while (ti < text.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === text[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < pat.length && pat[pi] === '*') {
      star = pi;
      pi += 1;
      mark = ti;
    } else if (star !== -1) {
      pi = star + 1;
      mark += 1;
      ti = mark;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi += 1;
  return pi === pat.length;
}

/**
 * 多段路径 Glob 匹配（支持跨目录 ** 与段内 * / ?），使用 Uint8Array 记忆化防指数退化
 */
export function matchPathGlob(patSegs, pathSegs) {
  const P = patSegs.length;
  const T = pathSegs.length;
  const stride = T + 1;
  const memo = new Uint8Array((P + 1) * stride);

  function dfs(pi, ti) {
    const key = pi * stride + ti;
    const cached = memo[key];
    if (cached !== 0) return cached === 2;

    let ok = false;
    if (pi === P && ti === T) {
      ok = true;
    } else if (pi < P && patSegs[pi] === '**') {
      ok = dfs(pi + 1, ti) || (ti < T && dfs(pi, ti + 1));
    } else if (pi < P && ti < T && matchSegmentWildcard(patSegs[pi], pathSegs[ti])) {
      ok = dfs(pi + 1, ti + 1);
    }

    memo[key] = ok ? 2 : 1;
    return ok;
  }

  return dfs(0, 0);
}

/**
 * 将已清理的 Glob 模式拆分为小写段数组并折叠冗余连续 ** 与段内多 *
 */
export function normalizeGlobSegments(cleanPattern) {
  const collapsed = String(cleanPattern || '').replace(/(?:\*\*\/)+/g, '**/');
  const rawSegs = collapsed.split('/').filter(Boolean);
  const segs = [];
  for (const rawSeg of rawSegs) {
    const seg = rawSeg === '**' ? '**' : rawSeg.replace(/\*{2,}/g, '*');
    if (seg === '**' && segs[segs.length - 1] === '**') continue;
    segs.push(seg.toLowerCase());
  }
  return segs;
}

/**
 * 便捷匹配函数：兼容字符串 Glob 模式与已预拆分的段数组，大小写不敏感
 */
export function matchGlob(pattern, relPath) {
  try {
    const normPath = normalizeSlashes(relPath).replace(/\/+$/, '');
    if (!normPath) return false;
    const pathSegs = normPath.split('/').filter(Boolean).map((seg) => seg.toLowerCase());
    if (pathSegs.length === 0) return false;

    if (Array.isArray(pattern)) {
      const patSegs = pattern
        .map((seg) => String(seg || '').trim())
        .filter(Boolean)
        .map((seg) => (seg === '**' ? '**' : seg.replace(/\*{2,}/g, '*').toLowerCase()));
      if (patSegs.length === 0) return false;
      return matchPathGlob(patSegs, pathSegs);
    }

    if (typeof pattern !== 'string') return false;
    const normPat = normalizeSlashes(pattern).replace(/\/+$/, '');
    if (!normPat) return false;

    if (normPat.includes('/')) {
      const patSegs = normalizeGlobSegments(normPat);
      if (patSegs.length === 0) return false;
      return matchPathGlob(patSegs, pathSegs);
    }

    if (normPat === '**') return true;
    const singlePat = normPat.replace(/\*{2,}/g, '*').toLowerCase();
    const base = pathSegs[pathSegs.length - 1];
    return matchSegmentWildcard(singlePat, base);
  } catch {
    return false;
  }
}
