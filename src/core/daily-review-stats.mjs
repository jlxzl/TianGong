/**
 * 天工（TianGong）日常代码审查门禁命中率与放行统计
 * 存储路径：${PLUGIN_DATA}/daily-review-stats.json（独立持久化，绝不污染 events.jsonl 拦截明细）
 * - 用于为日常审查阈值校准提供真实本机数据依据（拦截 / 审后通过 / 定向小修放行 / #skip-review 跳过 / 达上限 Fail-Open）
 * - 短文件锁 + 原子写回，全链路 Fail-Open
 */

import { join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';

export const DAILY_REVIEW_STATS_VERSION = 1;

const VALID_OUTCOMES = new Set([
  'interceptedCommit',
  'interceptedStop',
  'passedReviewed',
  'passedTargetedFix',
  'skippedByTag',
  'failOpenCapped'
]);

export function getDailyReviewStatsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'daily-review-stats.json');
}

export function createDefaultDailyReviewStats() {
  return {
    version: DAILY_REVIEW_STATS_VERSION,
    interceptedCommit: 0,
    interceptedStop: 0,
    passedReviewed: 0,
    passedTargetedFix: 0,
    skippedByTag: 0,
    failOpenCapped: 0,
    updatedAt: 0
  };
}

function toNonNegInt(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

export function sanitizeDailyReviewStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultDailyReviewStats();
  }
  return {
    version: DAILY_REVIEW_STATS_VERSION,
    interceptedCommit: toNonNegInt(raw.interceptedCommit),
    interceptedStop: toNonNegInt(raw.interceptedStop),
    passedReviewed: toNonNegInt(raw.passedReviewed),
    passedTargetedFix: toNonNegInt(raw.passedTargetedFix),
    skippedByTag: toNonNegInt(raw.skippedByTag),
    failOpenCapped: toNonNegInt(raw.failOpenCapped),
    updatedAt: toNonNegInt(raw.updatedAt)
  };
}

function readStatsInternal(filePath, { throwOnIoError = false } = {}) {
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnIoError) throw err;
    return createDefaultDailyReviewStats();
  }
  if (raw === null) return createDefaultDailyReviewStats();
  try {
    return sanitizeDailyReviewStats(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return createDefaultDailyReviewStats();
  }
}

export function readDailyReviewStats({ dataDir } = {}) {
  const stats = readStatsInternal(getDailyReviewStatsPath(dataDir));
  const totalIntercepted = stats.interceptedCommit + stats.interceptedStop;
  const totalPassed = stats.passedReviewed + stats.passedTargetedFix;
  const totalEvaluated = totalIntercepted + totalPassed + stats.skippedByTag + stats.failOpenCapped;
  return {
    ...stats,
    totalIntercepted,
    totalPassed,
    totalEvaluated
  };
}

export function recordDailyReviewOutcome(outcome, { dataDir, now = Date.now() } = {}) {
  if (!VALID_OUTCOMES.has(outcome)) return null;
  const filePath = getDailyReviewStatsPath(dataDir);
  const lockPath = `${filePath}.lock`;
  try {
    let updated = null;
    withFileLockSync(lockPath, () => {
      const current = readStatsInternal(filePath, { throwOnIoError: true });
      current[outcome] = toNonNegInt(current[outcome]) + 1;
      current.updatedAt = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
      atomicWriteFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`);
      updated = current;
    });
    return updated;
  } catch {
    return null;
  }
}
