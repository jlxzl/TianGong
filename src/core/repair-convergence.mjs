/**
 * 天工（TianGong）返修收敛与排障摘要引擎（契约 repair-convergence-v1）
 *
 * 设计铁律：
 * - 100% 纯同步、零 SQLite 依赖、零磁盘 IO、零第三方依赖（可被 Hook 间接可达模块安全导入）
 * - 全链路 Fail-Open：输入缺失、字段畸形或正文未标明数量时保守降级，绝不抛未捕获异常或误报假停滞
 * - 与 src/core/blueprint-evidence.mjs:2468-2500 保持一致的 TG-REVIEW PASS 0/0/0 洁净通过语义
 */

import { redactCredentialText } from './privacy-redact.mjs';

export const REPAIR_CAUSATION_NOTICE =
  '历史返修记录仅用于避免重复踩坑，不构成当前根因证明，一切以当前快照客观实测为准';

const SHA256_RE = /^[a-f0-9]{64}$/;
const HEADER_RE = /^TG-REVIEW\s+([^\s]+)\s+(PASS|FAIL)(?:\s+(\d+)\/(\d+)\/(\d+))?(?:\s+(.*))?$/;
const SUMMARY_TRIPLE_RE = /(?:^|[\s（(：:])(\d+)\s*Critical\s*[/,，]\s*(\d+)\s*Major\s*[/,，]\s*(\d+)\s*Minor/i;
const KEY_VALUE_CRITICAL_RE = /\bCritical\s*[:=：]\s*(\d+)\b/i;
const KEY_VALUE_MAJOR_RE = /\bMajor\s*[:=：]\s*(\d+)\b/i;
const KEY_VALUE_MINOR_RE = /\bMinor\s*[:=：]\s*(\d+)\b/i;
const NON_BLOCKING_SECTION_RE = /^(?:#{1,4}\s*|\*{0,2})(?:非阻断技术债|技术债清单|非阻断项|Non-?blocking)/i;
const ITEMIZED_SEVERITY_RE = /^(?:(?:[-*+]\s+|\d+[.)]\s+)(?:\*{0,2})\[?(Critical|Major|Minor)\]?|(?:\*{0,2})\[(Critical|Major|Minor)\])(?:\*{0,2})(?:\s*\[(?:INTRODUCED|PRE-EXISTING)\])?(?:\s*[:：\-—]|\s+\S)/i;
const EXTRA_SECRET_FALLBACK_PATTERNS = [
  /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9_]{8,}(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{8,}(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{12,}(?![A-Za-z0-9_-])/g,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|secret|密码|口令)\s*[:=：]\s*)([^\s,;，；"'`]+)/gi
];

function toNonNegInt(raw, fallback = 0) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'object' ||
    (typeof raw === 'string' && !raw.trim())
  ) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function toNullableNonNegInt(raw) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'object' ||
    (typeof raw === 'string' && !raw.trim())
  ) {
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function isSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function sanitizeFreeText(raw, maxChars = 100) {
  try {
    if (raw === null || raw === undefined) return '';
    let text = typeof raw === 'string' ? raw : String(raw);
    if (!text.trim()) return '';
    text = redactCredentialText(text);
    for (let i = 0; i < EXTRA_SECRET_FALLBACK_PATTERNS.length; i += 1) {
      const re = EXTRA_SECRET_FALLBACK_PATTERNS[i];
      if (i === EXTRA_SECRET_FALLBACK_PATTERNS.length - 1) {
        text = text.replace(re, '$1[已脱敏]');
      } else {
        text = text.replace(re, '[已脱敏]');
      }
    }
    text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    const limit = Math.max(1, Math.floor(Number(maxChars) || 100));
    const chars = Array.from(text);
    if (chars.length <= limit) return text;
    return chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd() + '…';
  } catch {
    return '';
  }
}

function extractSummaryLine(bodyLines, fallbackHeader) {
  for (const line of bodyLines) {
    const clean = String(line || '').trim();
    if (!clean) continue;
    if (/^TG-FINAL$/i.test(clean)) continue;
    return sanitizeFreeText(clean, 120);
  }
  return sanitizeFreeText(fallbackHeader, 120);
}

function extractBodySeverityCounts(bodyLines) {
  const blockingLines = [];
  for (const rawLine of bodyLines) {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed) continue;
    if (NON_BLOCKING_SECTION_RE.test(trimmed)) break;
    blockingLines.push(trimmed);
  }
  if (blockingLines.length === 0) {
    return { critical: 0, major: 0, minor: 0, countsKnown: false };
  }

  // 第一级：显式三元组汇总（如 "1 Critical / 2 Major / 0 Minor"），零计数不采信以免吞掉"未达 0/0/0"类说明
  for (const line of blockingLines) {
    const triple = SUMMARY_TRIPLE_RE.exec(line);
    if (triple) {
      const c = toNonNegInt(triple[1], 0);
      const m = toNonNegInt(triple[2], 0);
      const n = toNonNegInt(triple[3], 0);
      if (c > 0 || m > 0 || n > 0) {
        return { critical: c, major: m, minor: n, countsKnown: true };
      }
    }
  }

  // 第二级：显式键值计数（如 "Critical: 1, Major: 2, Minor: 0"），至少命中 2 个维度且总数 > 0 才采信
  let seenCritical = false;
  let seenMajor = false;
  let seenMinor = false;
  let kvCritical = 0;
  let kvMajor = 0;
  let kvMinor = 0;
  for (const line of blockingLines) {
    const mc = KEY_VALUE_CRITICAL_RE.exec(line);
    const mm = KEY_VALUE_MAJOR_RE.exec(line);
    const mn = KEY_VALUE_MINOR_RE.exec(line);
    if (mc) {
      kvCritical = toNonNegInt(mc[1], 0);
      seenCritical = true;
    }
    if (mm) {
      kvMajor = toNonNegInt(mm[1], 0);
      seenMajor = true;
    }
    if (mn) {
      kvMinor = toNonNegInt(mn[1], 0);
      seenMinor = true;
    }
  }
  const seenDims = Number(seenCritical) + Number(seenMajor) + Number(seenMinor);
  if (seenDims >= 2 && kvCritical + kvMajor + kvMinor > 0) {
    return { critical: kvCritical, major: kvMajor, minor: kvMinor, countsKnown: true };
  }

  // 第三级：按逐条缺陷标签统计（仅匹配列表条目或行首方括号标签，排除 Markdown 标题与普通陈述句）
  let itemCritical = 0;
  let itemMajor = 0;
  let itemMinor = 0;
  for (const line of blockingLines) {
    if (/(?:^|\s)0\s*(?:项|个)?\s*(?:Critical|Major|Minor)/i.test(line)) continue;
    if (/(?:Critical|Major|Minor)\s*[:=：]\s*(?:0|无|none)\b/i.test(line)) continue;
    const m = ITEMIZED_SEVERITY_RE.exec(line);
    if (!m) continue;
    const level = (m[1] || m[2] || '').toLowerCase();
    if (level === 'critical') itemCritical += 1;
    else if (level === 'major') itemMajor += 1;
    else if (level === 'minor') itemMinor += 1;
  }
  if (itemCritical + itemMajor + itemMinor > 0) {
    return { critical: itemCritical, major: itemMajor, minor: itemMinor, countsKnown: true };
  }

  return { critical: 0, major: 0, minor: 0, countsKnown: false };
}

/**
 * 解析独立审查汇报头与正文严重度维度
 * 严格保持与 blueprint-evidence.mjs:2468-2500 一致的洁净通过判定：
 * - 首行须为 `TG-REVIEW <digestId> PASS 0/0/0`（无多余尾随字符）
 * - 次行起有效说明非空且去首尾空白后长度 >= 10
 */
export function parseReviewVerdict(reportText, expectedDigestId = '') {
  const empty = {
    valid: false,
    digestId: '',
    status: 'invalid',
    critical: 0,
    major: 0,
    minor: 0,
    countsKnown: false,
    isCleanPass: false,
    hasBody: false,
    summaryLine: ''
  };
  if (typeof reportText !== 'string' || !reportText) return empty;

  const normalized = reportText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const rawFirstLine = lines[0] || '';
  const firstLine = rawFirstLine.trimEnd();
  const bodyLines = lines.slice(1);
  const bodyCompact = bodyLines
    .filter((line) => !/^TG-FINAL$/i.test(String(line || '').trim()))
    .join('')
    .trim();
  const hasBody = bodyCompact.length >= 10;
  const summaryLine = extractSummaryLine(bodyLines, firstLine);

  const match = HEADER_RE.exec(firstLine);
  if (!match) {
    return { ...empty, hasBody, summaryLine };
  }

  const digestId = match[1];
  const verdictWord = match[2];
  const hasHeaderCounts = match[3] !== undefined && match[4] !== undefined && match[5] !== undefined;
  const expected = String(expectedDigestId || '').trim();
  if (expected && digestId !== expected) {
    return { ...empty, digestId, hasBody, summaryLine };
  }

  if (verdictWord === 'PASS') {
    const critical = hasHeaderCounts ? toNonNegInt(match[3], 0) : 0;
    const major = hasHeaderCounts ? toNonNegInt(match[4], 0) : 0;
    const minor = hasHeaderCounts ? toNonNegInt(match[5], 0) : 0;
    const exactCleanHeader = rawFirstLine === `TG-REVIEW ${digestId} PASS 0/0/0`;
    const isCleanPass = Boolean(exactCleanHeader && hasBody && lines.length >= 2);
    return {
      valid: isCleanPass,
      digestId,
      status: isCleanPass ? 'pass' : 'invalid',
      critical,
      major,
      minor,
      countsKnown: hasHeaderCounts,
      isCleanPass,
      hasBody,
      summaryLine
    };
  }

  // FAIL 分支：首行非零 C/M/m 直接采信；首行不带数字或出现矛盾 0/0/0 时转入正文严重度提取
  if (hasHeaderCounts) {
    const headerCritical = toNonNegInt(match[3], 0);
    const headerMajor = toNonNegInt(match[4], 0);
    const headerMinor = toNonNegInt(match[5], 0);
    if (headerCritical > 0 || headerMajor > 0 || headerMinor > 0) {
      return {
        valid: true,
        digestId,
        status: 'fail',
        critical: headerCritical,
        major: headerMajor,
        minor: headerMinor,
        countsKnown: true,
        isCleanPass: false,
        hasBody,
        summaryLine
      };
    }
  }

  const bodyCounts = extractBodySeverityCounts(bodyLines);
  return {
    valid: true,
    digestId,
    status: 'fail',
    critical: bodyCounts.critical,
    major: bodyCounts.major,
    minor: bodyCounts.minor,
    countsKnown: bodyCounts.countsKnown,
    isCleanPass: false,
    hasBody,
    summaryLine
  };
}

/**
 * 规范化单条返修观测记录（审查返修与构测修复共用结构）
 */
export function normalizeRepairObservation(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const kindRaw = String(src.repairKind || '').trim().toLowerCase();
  const stageRaw = String(src.repairStage || '').trim().toLowerCase();
  const vRaw = src.verdict && typeof src.verdict === 'object' && !Array.isArray(src.verdict) ? src.verdict : {};
  const bRaw = src.build && typeof src.build === 'object' && !Array.isArray(src.build) ? src.build : {};

  return {
    repairKind: kindRaw === 'build' ? 'build' : 'review',
    repairStage: stageRaw === 'phase_review' ? 'phase_review' : 'slice',
    snapshotBefore: String(src.snapshotBefore || '').trim().slice(0, 128),
    snapshotAfter: String(src.snapshotAfter || '').trim().slice(0, 128),
    verdict: {
      critical: toNonNegInt(vRaw.critical, 0),
      major: toNonNegInt(vRaw.major, 0),
      minor: toNonNegInt(vRaw.minor, 0),
      countsKnown: Boolean(vRaw.countsKnown),
      protocolViolation: Boolean(vRaw.protocolViolation),
      touchedFilesDigest: String(vRaw.touchedFilesDigest || '').trim().slice(0, 128)
    },
    build: {
      failedCount: toNullableNonNegInt(bRaw.failedCount),
      totalCount: toNullableNonNegInt(bRaw.totalCount),
      cmdHash: String(bRaw.cmdHash || '').trim().slice(0, 128),
      narrowScreen: Boolean(bRaw.narrowScreen)
    },
    designReviewNote: sanitizeFreeText(src.designReviewNote, 240),
    handoverReason: sanitizeFreeText(src.handoverReason, 240),
    at: toNonNegInt(src.at ?? src.requestedAt ?? 0, 0)
  };
}

function compareSeverityTuple(a, b) {
  if (a.critical !== b.critical) return a.critical - b.critical;
  if (a.major !== b.major) return a.major - b.major;
  return a.minor - b.minor;
}

function formatVerdictToken(obs) {
  if (obs.verdict.protocolViolation) return 'protocol_violation';
  if (obs.verdict.countsKnown) {
    return `${obs.verdict.critical}/${obs.verdict.major}/${obs.verdict.minor}`;
  }
  return 'unknown';
}

function formatBuildToken(obs) {
  const f = obs.build.failedCount === null ? '?' : String(obs.build.failedCount);
  const t = obs.build.totalCount === null ? '' : `/${obs.build.totalCount}`;
  const narrow = obs.build.narrowScreen ? '[窄筛]' : '';
  return `${f}${t}${narrow}`;
}

function detectSnapshotUnchanged(segment) {
  if (segment.length === 0) return null;
  const curr = segment[segment.length - 1];
  const prev = segment.length >= 2 ? segment[segment.length - 2] : null;

  // 场景 1：最新返修尝试完结后 snapshotAfter 与 snapshotBefore 完全相同（零有效文件变动）
  if (curr.snapshotBefore && curr.snapshotAfter && curr.snapshotAfter === curr.snapshotBefore) {
    const shortHash = curr.snapshotBefore.slice(0, 12);
    return {
      stalled: true,
      reasonCode: 'snapshot_unchanged',
      streak: 1,
      trend: `${shortHash} -> ${shortHash}`,
      message: `返修前后快照完全一致（${shortHash}），本轮修复未产生有效文件改动`
    };
  }

  // 若最新一轮返修已完结且产生了实质文件变动（snapshotAfter !== snapshotBefore），说明已跳出空转快照
  const currMadeSnapshotChange = Boolean(
    curr.snapshotBefore && curr.snapshotAfter && curr.snapshotAfter !== curr.snapshotBefore
  );
  if (prev && !currMadeSnapshotChange) {
    // 场景 2：连续两轮触发返修时的 64 位 sha256 snapshotBefore 完全一致（且当前轮尚未产出新快照）
    if (isSha256(prev.snapshotBefore) && isSha256(curr.snapshotBefore) && prev.snapshotBefore === curr.snapshotBefore) {
      const shortHash = curr.snapshotBefore.slice(0, 12);
      return {
        stalled: true,
        reasonCode: 'snapshot_unchanged',
        streak: 2,
        trend: `${shortHash} == ${shortHash}`,
        message: `连续两轮在完全相同的快照基线（${shortHash}）上触发返修，未产生有效推进`
      };
    }

    // 场景 3：紧邻上一轮返修完结后快照未变，且本轮尚无新 snapshotAfter 证明改动（同时排除外部变动导致基线已迁移的情况）
    if (
      !curr.snapshotAfter &&
      prev.snapshotBefore &&
      prev.snapshotAfter &&
      prev.snapshotAfter === prev.snapshotBefore &&
      (!curr.snapshotBefore || curr.snapshotBefore === prev.snapshotAfter)
    ) {
      const shortHash = prev.snapshotBefore.slice(0, 12);
      return {
        stalled: true,
        reasonCode: 'snapshot_unchanged',
        streak: 2,
        trend: `${shortHash} -> ${shortHash}`,
        message: `上一轮返修完结后快照未发生任何变化（${shortHash}），继续叠补丁存在空转风险`
      };
    }
  }

  return null;
}

/**
 * 评估返修序列是否陷入非收敛停滞
 * 1. 先截断到最近一次 designReviewNote 之后的连续返修段，防 --design-reviewed 解锁后被旧历史瞬间重锁
 * 2. 依次检查 snapshot_unchanged / review_not_converging / build_not_converging
 */
export function evaluateRepairStall(entries = [], { repairKind = 'review', currentObservation = null, stallWindow = 2 } = {}) {
  const noStall = (trend = '') => ({
    stalled: false,
    reasonCode: '',
    streak: 0,
    trend,
    message: ''
  });

  const normalizedEntries = Array.isArray(entries) ? entries.map(normalizeRepairObservation) : [];
  // 先对历史记录独立按有效时间戳稳定升序排序，再决定是否将 currentObservation 纳入排序
  if (normalizedEntries.length > 1 && normalizedEntries.every((item) => item.at > 0)) {
    normalizedEntries.sort((a, b) => a.at - b.at);
  }

  const hasCurrent = Boolean(
    currentObservation &&
    typeof currentObservation === 'object' &&
    !Array.isArray(currentObservation)
  );
  const currObs = hasCurrent ? normalizeRepairObservation(currentObservation) : null;
  const all = currObs ? [...normalizedEntries, currObs] : [...normalizedEntries];

  if (all.length === 0) return noStall();

  if (currObs && currObs.at > 0 && all.every((item) => item.at > 0)) {
    all.sort((a, b) => a.at - b.at);
  }

  const win = Math.max(2, Math.floor(Number(stallWindow) || 2));

  // 查找最近一次 designReviewNote 节点
  let lastDesignIdx = -1;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i].designReviewNote) {
      lastDesignIdx = i;
      break;
    }
  }

  // 1) 无效快照停滞优先判定（含 --design-reviewed 当轮零改动完结或紧接同基线空转，解锁当下 snapshotAfter 为空仍放行）
  const snapshotSegment = lastDesignIdx >= 0 ? all.slice(lastDesignIdx) : all;
  const snapStall = detectSnapshotUnchanged(snapshotSegment);
  if (snapStall) return snapStall;

  // 审查与构测趋势截断至最近一次 designReviewNote 之后的连续返修段
  const segment = lastDesignIdx >= 0 ? all.slice(lastDesignIdx + 1) : all;
  if (segment.length === 0) return noStall();

  const effectiveKind = String(repairKind || 'review').trim().toLowerCase() === 'build' ? 'build' : 'review';

  // 2) 审查返修收敛判定（review_not_converging）
  if (effectiveKind === 'review') {
    const revEntries = segment.filter((e) => e.repairKind === 'review');
    const trend = revEntries.slice(-Math.max(win, 3)).map(formatVerdictToken).join(' -> ');
    if (revEntries.length < win) return noStall(trend);

    const tail = revEntries.slice(-win);
    if (tail.every((e) => e.verdict.protocolViolation)) {
      let streak = 0;
      for (let i = revEntries.length - 1; i >= 0; i -= 1) {
        if (revEntries[i].verdict.protocolViolation) streak += 1;
        else break;
      }
      return {
        stalled: true,
        reasonCode: 'review_not_converging',
        streak,
        trend,
        message: `连续 ${streak} 轮审查均出现协议违规（未产出合规结论），审查返修未收敛`
      };
    }

    // countsKnown === false 且非 protocolViolation 时保守不误判
    if (!tail.every((e) => e.verdict.countsKnown)) {
      return noStall(trend);
    }

    let allNonDecreasing = true;
    for (let i = 1; i < tail.length; i += 1) {
      if (compareSeverityTuple(tail[i].verdict, tail[i - 1].verdict) < 0) {
        allNonDecreasing = false;
        break;
      }
    }
    if (!allNonDecreasing) return noStall(trend);

    let streak = 1;
    for (let i = revEntries.length - 1; i >= 1; i -= 1) {
      const curr = revEntries[i];
      const prev = revEntries[i - 1];
      if (!curr.verdict.countsKnown || !prev.verdict.countsKnown) break;
      if (compareSeverityTuple(curr.verdict, prev.verdict) >= 0) {
        streak += 1;
      } else {
        break;
      }
    }

    return {
      stalled: true,
      reasonCode: 'review_not_converging',
      streak,
      trend,
      message: `最近连续 ${streak} 轮审查严重度元组未严格下降（${trend}），判定为审查返修停滞`
    };
  }

  // 3) 构测修复收敛判定（build_not_converging）
  const buildEntries = segment.filter((e) => e.repairKind === 'build');
  if (buildEntries.length < win) {
    return noStall(buildEntries.map(formatBuildToken).join(' -> '));
  }

  const latestBuild = buildEntries[buildEntries.length - 1];
  const scopedBuilds = latestBuild.build.narrowScreen
    ? buildEntries
    : buildEntries.filter(
        (e) => !e.build.narrowScreen && (!latestBuild.build.cmdHash || e.build.cmdHash === latestBuild.build.cmdHash)
      );
  const trend = scopedBuilds.slice(-Math.max(win, 3)).map(formatBuildToken).join(' -> ');
  if (scopedBuilds.length < win) return noStall(trend);

  const tail = scopedBuilds.slice(-win);
  const isBuildNonConvergingStep = (prev, curr) => {
    if (curr.build.narrowScreen) return true;
    if (prev.build.failedCount === null || curr.build.failedCount === null) return null;
    return curr.build.failedCount >= prev.build.failedCount;
  };

  let allStalled = true;
  for (let i = 1; i < tail.length; i += 1) {
    const step = isBuildNonConvergingStep(tail[i - 1], tail[i]);
    if (step !== true) {
      allStalled = false;
      break;
    }
  }
  if (!allStalled) return noStall(trend);

  let streak = 1;
  for (let i = scopedBuilds.length - 1; i >= 1; i -= 1) {
    const step = isBuildNonConvergingStep(scopedBuilds[i - 1], scopedBuilds[i]);
    if (step === true) streak += 1;
    else break;
  }

  const hasNarrow = tail.some((e) => e.build.narrowScreen);
  return {
    stalled: true,
    reasonCode: 'build_not_converging',
    streak,
    trend,
    message: hasNarrow
      ? `最近连续 ${streak} 轮构测修复存在缩窄测试范围（narrowScreen）或失败数未严格下降（${trend}），不视为有效收敛`
      : `最近连续 ${streak} 轮构测失败数未严格下降（${trend}），判定为构测修复停滞`
  };
}

function collectBlueprintSlicesMap(bp) {
  const map = new Map();
  if (!bp || !Array.isArray(bp.phases)) return map;
  for (const phase of bp.phases) {
    const waves = phase?.stages?.build?.waves;
    if (!Array.isArray(waves)) continue;
    for (const wave of waves) {
      const slices = wave?.slices;
      if (!Array.isArray(slices)) continue;
      for (const slice of slices) {
        if (!slice || typeof slice !== 'object' || !slice.id) continue;
        map.set(slice.id, {
          sliceId: String(slice.id),
          phaseId: String(phase.id || ''),
          title: sanitizeFreeText(slice.title || '', 80),
          status: String(slice.status || 'pending')
        });
      }
    }
  }
  return map;
}

function unwrapPrivateAuditEntries(rawAudit) {
  if (Array.isArray(rawAudit)) return rawAudit;
  if (rawAudit && typeof rawAudit === 'object' && Array.isArray(rawAudit.entries)) {
    return rawAudit.entries;
  }
  return [];
}

/**
 * 确定性聚合未验收或曾返修切片的有界排障视图
 */
export function buildRepairDigest(bp, { privateAuditsBySlice = {}, maxSlices = 6, maxEntriesPerSlice = 3 } = {}) {
  const limitSlices = Math.max(1, Math.floor(Number(maxSlices) || 6));
  const limitEntries = Math.max(1, Math.floor(Number(maxEntriesPerSlice) || 3));

  if (!bp || typeof bp !== 'object') {
    return {
      slices: [],
      truncatedCount: 0,
      causationNotice: REPAIR_CAUSATION_NOTICE
    };
  }

  const sliceMetaMap = collectBlueprintSlicesMap(bp);
  const attempts = Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : [];
  const sliceEvidence = bp.runtime?.sliceEvidence && typeof bp.runtime.sliceEvidence === 'object'
    ? bp.runtime.sliceEvidence
    : {};
  const auditSource = privateAuditsBySlice && typeof privateAuditsBySlice === 'object'
    ? privateAuditsBySlice
    : {};

  const inactiveStatuses = new Set(['accepted', 'pending', 'skipped', 'completed']);
  const candidateIds = new Set();
  for (const [sid, meta] of sliceMetaMap.entries()) {
    if (!inactiveStatuses.has(meta.status)) {
      candidateIds.add(sid);
    } else if (Number(sliceEvidence[sid]?.repairs || 0) > 0) {
      candidateIds.add(sid);
    }
  }
  for (const att of attempts) {
    if (!att || typeof att !== 'object' || !att.sliceId) continue;
    if (att.mode === 'repair' && att.status !== 'aborted') {
      candidateIds.add(String(att.sliceId));
    }
  }
  for (const [sid, rawAudit] of Object.entries(auditSource)) {
    if (unwrapPrivateAuditEntries(rawAudit).length > 0) {
      candidateIds.add(String(sid));
    }
  }

  const builtSlices = [];
  for (const sliceId of candidateIds) {
    const meta = sliceMetaMap.get(sliceId) || {
      sliceId,
      phaseId: '',
      title: '',
      status: 'unknown'
    };
    const abortedIds = new Set(
      attempts
        .filter((a) => a && a.sliceId === sliceId && a.status === 'aborted' && typeof a.attemptId === 'string' && a.attemptId.trim())
        .map((a) => a.attemptId.trim())
    );
    const sliceRepairs = attempts.filter(
      (a) => a && a.sliceId === sliceId && a.mode === 'repair' && a.status !== 'aborted'
    );
    const privateList = unwrapPrivateAuditEntries(auditSource[sliceId]);

    const privateQueueById = new Map();
    const anonPrivateEntries = [];
    for (let i = 0; i < privateList.length; i += 1) {
      const p = privateList[i];
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      const pStatus = String(p.status || '').trim().toLowerCase();
      const realPid = typeof p.attemptId === 'string' && p.attemptId.trim() ? p.attemptId.trim() : '';
      if (pStatus === 'aborted' || (realPid && abortedIds.has(realPid))) continue;
      if (realPid) {
        if (!privateQueueById.has(realPid)) privateQueueById.set(realPid, []);
        privateQueueById.get(realPid).push(p);
      } else {
        anonPrivateEntries.push(p);
      }
    }

    const mergedEntries = [];
    let anonSeq = 0;
    for (let i = 0; i < sliceRepairs.length; i += 1) {
      const att = sliceRepairs[i];
      const realAid = typeof att.attemptId === 'string' && att.attemptId.trim() ? att.attemptId.trim() : '';
      const queue = realAid ? privateQueueById.get(realAid) : null;
      const audited = queue && queue.length > 0 ? queue.shift() : null;
      const attemptId = realAid || `anon-attempt-${++anonSeq}`;
      const mergedRaw = audited
        ? {
            ...att,
            ...audited,
            handoverReason: audited.handoverReason || att.handoverReason || '',
            designReviewNote: audited.designReviewNote || att.designReviewNote || '',
            snapshotBefore: audited.snapshotBefore || att.snapshotBefore || '',
            snapshotAfter: audited.snapshotAfter || att.snapshotAfter || '',
            at: toNonNegInt(audited.at, 0) || toNonNegInt(att.at, 0) || toNonNegInt(att.requestedAt, 0)
          }
        : {
            ...att,
            at: toNonNegInt(att.at, 0) || toNonNegInt(att.requestedAt, 0)
          };
      mergedEntries.push({
        attemptId,
        _order: mergedEntries.length,
        memberName: sanitizeFreeText(att.memberName || audited?.memberName || '', 40),
        obs: normalizeRepairObservation(mergedRaw)
      });
    }

    for (const [realPid, queue] of privateQueueById.entries()) {
      for (const audited of queue) {
        mergedEntries.push({
          attemptId: realPid,
          _order: mergedEntries.length,
          memberName: sanitizeFreeText(audited.memberName || '', 40),
          obs: normalizeRepairObservation(audited)
        });
      }
    }

    for (const audited of anonPrivateEntries) {
      mergedEntries.push({
        attemptId: `anon-audit-${++anonSeq}`,
        _order: mergedEntries.length,
        memberName: sanitizeFreeText(audited.memberName || '', 40),
        obs: normalizeRepairObservation(audited)
      });
    }

    const ordered = mergedEntries.sort((a, b) => {
      if (a.obs.at !== b.obs.at) return a.obs.at - b.obs.at;
      const cmp = a.attemptId.localeCompare(b.attemptId, 'en', { numeric: true });
      return cmp !== 0 ? cmp : a._order - b._order;
    });

    const totalRepairs = ordered.length;
    const isUnacceptedActive = sliceMetaMap.has(sliceId) && !inactiveStatuses.has(meta.status);
    if (totalRepairs === 0 && !isUnacceptedActive) continue;

    const reviewRepairs = ordered.filter((item) => item.obs.repairKind !== 'build').length;
    const buildRepairs = totalRepairs - reviewRepairs;
    const latestKind = ordered.length > 0 ? ordered[ordered.length - 1].obs.repairKind : 'review';
    const stall = ordered.length > 0
      ? evaluateRepairStall(ordered.map((x) => x.obs), { repairKind: latestKind })
      : { stalled: false, reasonCode: '', streak: 0, trend: '', message: '' };

    const recentSlice = ordered.slice(-limitEntries).map((item) => ({
      attemptId: item.attemptId,
      memberName: item.memberName,
      repairKind: item.obs.repairKind,
      repairStage: item.obs.repairStage,
      snapshotBefore: item.obs.snapshotBefore,
      snapshotAfter: item.obs.snapshotAfter,
      verdict: item.obs.verdict,
      build: item.obs.build,
      handoverReason: sanitizeFreeText(item.obs.handoverReason, 100),
      designReviewNote: sanitizeFreeText(item.obs.designReviewNote, 100),
      at: item.obs.at
    }));

    const latestAt = ordered.length > 0 ? ordered[ordered.length - 1].obs.at : 0;
    builtSlices.push({
      sliceId: meta.sliceId,
      phaseId: meta.phaseId,
      title: meta.title,
      status: meta.status,
      totalRepairs,
      reviewRepairs,
      buildRepairs,
      stall,
      entries: recentSlice,
      truncatedEntriesCount: Math.max(0, ordered.length - recentSlice.length),
      latestAt,
      _isUnacceptedActive: isUnacceptedActive
    });
  }

  builtSlices.sort((a, b) => {
    const rank = (s) => {
      if (s._isUnacceptedActive && s.totalRepairs > 0) return 0;
      if (s._isUnacceptedActive) return 1;
      return 2;
    };
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt;
    if (b.totalRepairs !== a.totalRepairs) return b.totalRepairs - a.totalRepairs;
    return a.sliceId.localeCompare(b.sliceId);
  });

  const slices = builtSlices.slice(0, limitSlices).map(({ latestAt: _ignored, _isUnacceptedActive: _ignoredActive, ...rest }) => rest);
  return {
    slices,
    truncatedCount: Math.max(0, builtSlices.length - slices.length),
    causationNotice: REPAIR_CAUSATION_NOTICE
  };
}

/**
 * 将返修排障摘要格式化为紧凑、零 emoji 的多行中文文本
 */
export function formatRepairDigestLines(digest) {
  if (!digest || typeof digest !== 'object' || !Array.isArray(digest.slices) || digest.slices.length === 0) {
    return [];
  }

  const lines = [
    `【返修排障摘要】共 ${digest.slices.length} 个切片${digest.truncatedCount > 0 ? `（另有 ${digest.truncatedCount} 个已省略）` : ''}`
  ];

  for (const s of digest.slices) {
    const stallPart = s.stall?.stalled
      ? ` | 停滞告警：${s.stall.reasonCode}${s.stall.trend ? `（${s.stall.trend}）` : ''}`
      : '';
    lines.push(
      `- ${s.sliceId} [${s.status}] 返修 ${s.totalRepairs} 轮（审查 ${s.reviewRepairs} / 构测 ${s.buildRepairs}）${stallPart}`
    );
    for (const e of (Array.isArray(s.entries) ? s.entries : [])) {
      const obsMetric = e.repairKind === 'build'
        ? `失败=${e.build?.failedCount ?? '?'}${e.build?.totalCount != null ? `/${e.build.totalCount}` : ''}${e.build?.narrowScreen ? '(窄筛)' : ''}`
        : (e.verdict?.protocolViolation
            ? '协议违规'
            : (e.verdict?.countsKnown
                ? `${e.verdict.critical}/${e.verdict.major}/${e.verdict.minor}`
                : '计数未知'));
      const parts = [`[${e.repairKind}/${e.repairStage}] ${obsMetric}`];
      if (e.handoverReason) parts.push(`原因：${e.handoverReason}`);
      if (e.designReviewNote) parts.push(`设计收敛：${e.designReviewNote}`);
      lines.push(`  · ${parts.join(' | ')}`);
    }
    if (s.truncatedEntriesCount > 0) {
      lines.push(`  · （更早 ${s.truncatedEntriesCount} 条返修记录已省略）`);
    }
  }

  lines.push(`- 注：${digest.causationNotice || REPAIR_CAUSATION_NOTICE}`);
  return lines;
}
