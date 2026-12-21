/**
 * 天工（TianGong）额度周期冷热分库 SQLite 存储引擎（基于 Node 内置 node:sqlite，零第三方依赖）
 * - 按业务域独立分库：${PLUGIN_DATA}/db/quota.db（与未来其他长周期模块物理隔离，不互抢写锁与 WAL）
 * - 垂直分表防膨胀：
 *   1) quota_cycles 仅存固定标量摘要与校准结果（~250 B/行，挂覆盖索引，列表/趋势/Hook 扫描毫秒级）
 *   2) quota_cycle_details 独立 B-Tree 存 checkpoints 轨迹明细，仅展开单周期或活跃采样回算时按主键点查
 * - 按年自动冷热切分：热库固定保留活跃周期 + 近 400 天归档（覆盖 30天/90天/1年 全在热库命中）；
 *   超 400 天的已归档周期自动按年事务迁移至 ${PLUGIN_DATA}/db/quota-archive-YYYY.db 并增量回收页空间
 * - 并发与 Windows 兼容：热库启用 WAL + synchronous=NORMAL + busy_timeout=3000 + incremental auto_vacuum；
 *   所有连接均在 finally 中关闭，避免句柄占用；全链路 Fail-Open
 */

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import { detectCredentialLabel, redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import {
  MAX_BYOK_TIMELINE_ENTRIES,
  collapseByokTimelineEntries,
  normalizeByokState
} from './host-byok.mjs';
import {
  CALIBRATION_VERSION,
  MIN_FRACTION_CHANGE,
  analyzeQuotaCycle,
  extractAccountEmailFromId,
  extractBucketIdFromRecord,
  getQuotaPoolKey,
  getQuotaPoolLabel,
  getWindowName,
  isIdleQuotaCycle,
  toFiniteOrNull
} from './quota-calibration.mjs';

export const QUOTA_STORE_SCHEMA_VERSION = 2;
export const HOT_RETENTION_DAYS = 400;
export const HOT_RETENTION_MS = HOT_RETENTION_DAYS * 24 * 3600 * 1000;
export const ROLLOVER_INTERVAL_MS = 24 * 3600 * 1000;
export const MAX_TIMELINE_ENTRIES = 256;

const ARCHIVE_FILE_RE = /^quota-archive-(\d{4})\.db$/;

function resolvePluginDataDir({ dataDir, appDataDir } = {}) {
  if (typeof dataDir === 'string' && dataDir.trim()) {
    return dataDir.trim();
  }
  if (typeof appDataDir === 'string' && appDataDir.trim()) {
    return join(appDataDir.trim(), 'plugin_data', 'tiangong');
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return join(home, '.gemini', 'antigravity', 'plugin_data', 'tiangong');
}

export function getQuotaDbDir(opts = {}) {
  return join(resolvePluginDataDir(opts), 'db');
}

export function getQuotaHotDbPath(opts = {}) {
  return join(getQuotaDbDir(opts), 'quota.db');
}

export function getQuotaArchiveDbPath(year, opts = {}) {
  const safeYear = Math.max(1970, Math.min(9999, Math.trunc(Number(year) || 1970)));
  return join(getQuotaDbDir(opts), `quota-archive-${safeYear}.db`);
}

export function getLegacyQuotaJsonPaths(opts = {}) {
  const baseDir = resolvePluginDataDir(opts);
  return {
    samplesPath: join(baseDir, 'quota-samples.json'),
    timelinePath: join(baseDir, 'account-timeline.json')
  };
}

export function listQuotaArchiveFiles(opts = {}) {
  const dbDir = getQuotaDbDir(opts);
  if (!existsSync(dbDir)) return [];
  try {
    const names = readdirSync(dbDir);
    const out = [];
    for (const name of names) {
      const m = ARCHIVE_FILE_RE.exec(name);
      if (!m) continue;
      const year = Number(m[1]);
      if (!Number.isInteger(year)) continue;
      out.push({
        year,
        filename: name,
        path: join(dbDir, name)
      });
    }
    out.sort((a, b) => b.year - a.year);
    return out;
  } catch {
    return [];
  }
}

export function buildCycleKey(record) {
  if (typeof record?.cycleKey === 'string' && record.cycleKey.trim()) {
    return record.cycleKey.trim();
  }
  const id = String(record?.id || record?.bucketRecordId || '').trim();
  const resetMs = Number(record?.resetTimeMs || 0);
  const startMs = Number(record?.cycleStartMs || 0);
  const cps = Array.isArray(record?.checkpoints) ? record.checkpoints : [];
  const firstAt = cps.length > 0 ? Number(cps[0]?.atMs || 0) : Number(record?.lastAt || 0);
  const anchor = resetMs > 0 ? Math.round(resetMs) : (startMs > 0 ? Math.round(startMs) : Math.round(firstAt || Date.now()));
  return `${id}@${anchor}`;
}

function initQuotaSchema(db, { includeTimeline = true } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quota_cycles (
      cycle_key TEXT PRIMARY KEY,
      bucket_record_id TEXT NOT NULL,
      account_email TEXT NOT NULL DEFAULT '',
      pool_key TEXT NOT NULL DEFAULT 'gemini',
      bucket_id TEXT NOT NULL,
      group_name TEXT NOT NULL DEFAULT '',
      window_name TEXT NOT NULL DEFAULT '5h',
      active INTEGER NOT NULL DEFAULT 0,
      cycle_start_ms INTEGER NOT NULL DEFAULT 0,
      reset_time_ms INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL DEFAULT 0,
      fraction REAL NOT NULL DEFAULT 1,
      checkpoint_count INTEGER NOT NULL DEFAULT 0,
      has_remote_gap INTEGER NOT NULL DEFAULT 0,
      remote_gap_locked INTEGER NOT NULL DEFAULT 0,
      has_byok_overlap INTEGER NOT NULL DEFAULT 0,
      byok_excluded_requests INTEGER NOT NULL DEFAULT 0,
      byok_excluded_cost_usd REAL,
      observed_cost_usd REAL,
      observed_tokens INTEGER,
      observed_requests INTEGER,
      unpriced_requests INTEGER NOT NULL DEFAULT 0,
      estimate_usd REAL,
      usd_per_pct REAL,
      remaining_usd REAL,
      estimate_tokens INTEGER,
      remaining_tokens INTEGER,
      confidence TEXT NOT NULL DEFAULT 'unknown',
      rebound_count INTEGER NOT NULL DEFAULT 0,
      active_ms INTEGER,
      burn_basis TEXT NOT NULL DEFAULT 'none',
      burn_pct_per_hour REAL,
      burn_usd_per_hour REAL,
      estimated_hours_to_deplete REAL,
      cal_version INTEGER NOT NULL DEFAULT ${CALIBRATION_VERSION}
    );

    CREATE INDEX IF NOT EXISTS idx_qc_active
      ON quota_cycles (active, bucket_record_id, last_at DESC);
    CREATE INDEX IF NOT EXISTS idx_qc_range
      ON quota_cycles (last_at DESC, reset_time_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_qc_filter
      ON quota_cycles (pool_key, window_name, account_email, last_at DESC);
    CREATE INDEX IF NOT EXISTS idx_qc_bucket_reset
      ON quota_cycles (bucket_record_id, reset_time_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_qc_archive
      ON quota_cycles (active, reset_time_ms, last_at);

    CREATE TABLE IF NOT EXISTS quota_cycle_details (
      cycle_key TEXT PRIMARY KEY,
      checkpoints_json TEXT NOT NULL,
      point_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);

  if (includeTimeline) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS account_timeline (
        since_ms INTEGER NOT NULL,
        email TEXT NOT NULL,
        PRIMARY KEY (since_ms, email)
      );

      CREATE TABLE IF NOT EXISTS byok_timeline (
        since_ms INTEGER PRIMARY KEY,
        active INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT ''
      );
    `);
  }

  // 兼容已有热库与历史年度冷库：按需无损补齐新增列（活跃时长、燃尽口径与 BYOK 隔离字段）
  const existingCols = new Set(
    db.prepare('PRAGMA table_info(quota_cycles)').all().map((r) => String(r?.name || ''))
  );
  if (!existingCols.has('active_ms')) {
    db.exec('ALTER TABLE quota_cycles ADD COLUMN active_ms INTEGER;');
  }
  if (!existingCols.has('burn_basis')) {
    db.exec("ALTER TABLE quota_cycles ADD COLUMN burn_basis TEXT NOT NULL DEFAULT 'none';");
  }
  if (!existingCols.has('has_byok_overlap')) {
    db.exec('ALTER TABLE quota_cycles ADD COLUMN has_byok_overlap INTEGER NOT NULL DEFAULT 0;');
  }
  if (!existingCols.has('byok_excluded_requests')) {
    db.exec('ALTER TABLE quota_cycles ADD COLUMN byok_excluded_requests INTEGER NOT NULL DEFAULT 0;');
  }
  if (!existingCols.has('byok_excluded_cost_usd')) {
    db.exec('ALTER TABLE quota_cycles ADD COLUMN byok_excluded_cost_usd REAL;');
  }

  db.prepare(
    'INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)'
  ).run('schema_version', String(QUOTA_STORE_SCHEMA_VERSION));
}

export function resolveQuotaSqliteSynchronousMode() {
  return process.env.TIANGONG_HOME_PER_DATA_DIR === '1' && process.env.TIANGONG_TEST_SQLITE_SYNC === 'OFF'
    ? 'OFF'
    : 'NORMAL';
}

function openWritableDb(dbPath, { journalMode = 'WAL', includeTimeline = true } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const isNew = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    // 必须最先配置 busy_timeout，避免多进程首次并发建库时 auto_vacuum / journal_mode 立即 SQLITE_BUSY
    db.exec('PRAGMA busy_timeout = 3000;');
    if (isNew) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    db.exec(`PRAGMA journal_mode = ${journalMode};`);
    db.exec(`PRAGMA synchronous = ${resolveQuotaSqliteSynchronousMode()};`);
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -4000;');
    if (journalMode === 'WAL') {
      db.exec('PRAGMA wal_autocheckpoint = 200;');
    }
    initQuotaSchema(db, { includeTimeline });
    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
    return db;
  } catch {
    try { db?.close(); } catch { /* noop */ }
    // Windows WAL 未 checkpoint 场景兜底：常规打开后立刻设 query_only=ON 仅允许读操作
    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
      return db;
    } catch {
      try { db?.close(); } catch { /* noop */ }
      return null;
    }
  }
}

function getMeta(db, key) {
  try {
    const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key);
    return row ? String(row.value) : null;
  } catch {
    return null;
  }
}

function setMeta(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(key, String(value));
}

// 采样顺序独立于账号和窗口。只接收两个时钟值，旧 JSON 迁移时不复制其他字段。
export function quotaObservation(value) {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value?.atMs) || value.atMs <= 0 ||
      typeof value.startedNs !== 'string' || !/^\d{1,20}$/.test(value.startedNs)) {
    throw new Error('无法确认额度采样时间。');
  }
  return { atMs: value.atMs, startedNs: value.startedNs };
}

function readQuotaObservation(db) {
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'quota_observation'").get();
  if (!row) return null;
  try { return quotaObservation(JSON.parse(row.value)); }
  catch { throw new Error('无法确认已有额度采样顺序。'); }
}

function parseUsageRhythmMeta(raw) {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const dailyActiveHours = toFiniteOrNull(val.dailyActiveHours);
      const activeDays = Math.max(0, Math.round(Number(val.activeDays || 0)));
      const observedDays = Math.max(0, Math.round(Number(val.observedDays || 0)));
      const windowDays = Math.max(1, Math.round(Number(val.windowDays || 14)));
      const updatedAt = Math.max(0, Math.round(Number(val.updatedAt || 0)));
      out[key] = {
        available: Boolean(val.available && dailyActiveHours !== null && dailyActiveHours > 0),
        dailyActiveHours: dailyActiveHours !== null && dailyActiveHours > 0 ? dailyActiveHours : null,
        activeDays,
        observedDays,
        windowDays,
        updatedAt
      };
    }
    return out;
  } catch {
    return {};
  }
}

function readUsageRhythmFromDb(db) {
  return parseUsageRhythmMeta(getMeta(db, 'usage_rhythm_json'));
}

function readByokStateFromDb(db) {
  const raw = getMeta(db, 'byok_state_json');
  if (!raw) {
    return { active: false, detected: false, source: '', updatedAt: 0 };
  }
  try {
    return normalizeByokState(JSON.parse(raw));
  } catch {
    return { active: false, detected: false, source: '', updatedAt: 0 };
  }
}

function readByokTimelineFromDb(db) {
  try {
    const rows = db.prepare('SELECT since_ms, active, source FROM byok_timeline ORDER BY since_ms ASC').all();
    return collapseByokTimelineEntries(
      rows.map((r) => ({
        sinceMs: Number(r.since_ms),
        active: Number(r.active) === 1,
        source: String(r.source || '')
      })),
      MAX_BYOK_TIMELINE_ENTRIES
    );
  } catch {
    return [];
  }
}

function recordByokStateOnOpenDb(db, active, { source = '', now = Date.now() } = {}) {
  const prevState = readByokStateFromDb(db);
  let timeline = readByokTimelineFromDb(db);
  const ts = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.round(Number(now)) : Date.now();
  const boolActive = Boolean(active);
  const cleanSource = typeof source === 'string' && source.trim() ? redactCredentialText(source).trim() : prevState.source;

  const nextState = {
    active: boolActive,
    detected: true,
    source: cleanSource,
    updatedAt: ts
  };
  setMeta(db, 'byok_state_json', JSON.stringify(nextState));

  let changed = !prevState.detected || prevState.active !== boolActive;
  if (timeline.length === 0) {
    const sinceMs = boolActive ? ts : 0;
    db.prepare('INSERT OR REPLACE INTO byok_timeline (since_ms, active, source) VALUES (?, ?, ?)').run(
      sinceMs,
      boolActive ? 1 : 0,
      cleanSource
    );
    timeline = [{ sinceMs, active: boolActive, source: cleanSource }];
  } else {
    const last = timeline[timeline.length - 1];
    if (Boolean(last.active) !== boolActive) {
      const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
      db.prepare('INSERT OR REPLACE INTO byok_timeline (since_ms, active, source) VALUES (?, ?, ?)').run(
        sinceMs,
        boolActive ? 1 : 0,
        cleanSource
      );
      timeline.push({ sinceMs, active: boolActive, source: cleanSource });
      changed = true;
      if (timeline.length > MAX_BYOK_TIMELINE_ENTRIES) {
        const keepFrom = timeline[timeline.length - MAX_BYOK_TIMELINE_ENTRIES].sinceMs;
        db.prepare('DELETE FROM byok_timeline WHERE since_ms < ?').run(keepFrom);
        timeline = timeline.slice(-MAX_BYOK_TIMELINE_ENTRIES);
      }
    }
  }
  return { state: nextState, timeline, changed };
}

function parseCheckpointsJson(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// 账号、桶和周期都是跨表关联键，替换成占位会串号。发现异常由外层事务回滚，
// 不写迁移标志、不删除原始记录。分组名称和观测说明只用作展示，可写脱敏副本。
export function checkQuotaIdentifiers(...values) {
  if (values.some(detectCredentialLabel)) throw new Error('额度标识含疑似凭据或无法检查，已暂停写入。');
}

export function safeQuotaPayload(value) {
  const safe = redactCredentialsDeep(value);
  if (safe.failed) throw new Error('额度记录无法完整检查，已暂停写入。');
  return safe.value;
}

// 历史周期及其校准以稀疏末点为准，末点缺值不能回退到摘要。
export function quotaSampleFraction(record) {
  const points = record?.checkpoints;
  if (points != null && !Array.isArray(points)) return null;
  const value = points?.length ? points.at(-1)?.fraction : record?.fraction;
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

// schema_meta 只存两个当前窗口，与周期在同一事务发布。旧库表、检查点、年度冷库均不改变。
function writeLiveSample(db, record) {
  const match = record.id.match(/::(gemini-(?:5h|weekly))$/);
  if (!match || !record.active) return;
  let sample = record.liveSample;
  if (sample === undefined) {
    // 旧 JSON 曾同时保存真实顶层读数与稀疏检查点。仅在顶层确实提供一个独立、
    // 非满额的新读数时保留它，不能为缺值、旧心跳或钳制后的满额补造来源。
    const last = Array.isArray(record.checkpoints) ? record.checkpoints.at(-1) : null;
    if (!Number.isSafeInteger(last?.atMs) || last.atMs >= record.lastAt ||
        !Number.isFinite(record.fraction) || record.fraction === 1 || record.fraction === last.fraction) return;
    sample = { atMs: record.lastAt, resetTimeMs: record.resetTimeMs, fraction: record.fraction };
  }
  const atMs = Number.isSafeInteger(sample?.atMs) ? sample.atMs : 0;
  const resetTimeMs = Number.isSafeInteger(sample?.resetTimeMs) ? sample.resetTimeMs : 0;
  checkQuotaIdentifiers(record.id);
  const fraction = sample && sample.fraction === record.fraction ? quotaSampleFraction({ fraction: sample.fraction }) : null;
  const live = { id: record.id, atMs, resetTimeMs, fraction };
  if (sample?.fraction === null && sample.protection) {
    const saved = sample.protection;
    if (saved.atMs === record.lastAt && saved.resetTimeMs === record.resetTimeMs &&
        Number.isSafeInteger(saved.atMs) && Number.isSafeInteger(saved.resetTimeMs) &&
        quotaSampleFraction({ fraction: saved.fraction }) !== null) {
      live.protection = { atMs: saved.atMs, resetTimeMs: saved.resetTimeMs, fraction: saved.fraction };
    }
  }
  setMeta(db, 'live_' + match[1], JSON.stringify(live));
}

// 即时读数必须与历史摘要属于同一桶、同一周期和同一采样时刻。若相差已足以追加
// 检查点，二者理应同步更新，此时不再接受不一致的记录。
export function applyLiveQuotaSample(entry, sample, forProtection = false) {
  // 缺报的时间只用于拒绝迟到包，不能更新已有保护的年龄或作为自动提炼的健康凭据。
  if (forProtection && entry?.fresh && sample?.fraction === null && sample.protection &&
      Number.isSafeInteger(sample.atMs) && sample.atMs >= entry.lastAt && entry.resetTimeMs > entry.lastAt) {
    sample = { ...sample.protection, id: sample.id };
  }
  if (!entry || !sample || entry.id !== sample.id || entry.lastAt !== sample.atMs ||
      entry.resetTimeMs !== sample.resetTimeMs || !Number.isSafeInteger(sample.atMs) ||
      !Number.isFinite(sample.fraction) || sample.fraction < 0 || sample.fraction > 1 ||
      Math.abs(entry.fraction - sample.fraction) >= MIN_FRACTION_CHANGE) return null;
  const { fraction } = sample;
  return { ...entry, fraction, remainingPct: Number((fraction * 100).toFixed(2)),
    usedPct: Number(((1 - fraction) * 100).toFixed(2)) };
}

function normalizeRecordToDbParams(record, { now = Date.now() } = {}) {
  checkQuotaIdentifiers(record?.id, record?.bucketRecordId, record?.cycleKey, record?.bucketId, record?.accountEmail);
  const checkpoints = Array.isArray(record?.checkpoints) ? record.checkpoints : [];
  const lastCp = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
  // 旧库 fraction 为 NOT NULL。用域外值表示无法核实，原始 JSON 和检查点不动。
  const fraction = quotaSampleFraction(record) ?? -1;
  const bucketRecordId = String(record?.id || record?.bucketRecordId || '').trim();
  const bucketId = extractBucketIdFromRecord({ id: bucketRecordId, bucketId: record?.bucketId });
  const accountEmail = (typeof record?.accountEmail === 'string' && record.accountEmail.trim())
    ? record.accountEmail.trim().toLowerCase()
    : extractAccountEmailFromId(bucketRecordId);
  const poolKey = getQuotaPoolKey(bucketId, bucketRecordId, record?.group || record?.groupName || '');
  const windowName = getWindowName(record?.window || record?.windowName, bucketId, bucketRecordId);
  const resetTimeMs = Math.max(0, Math.round(Number(record?.resetTimeMs || 0)));
  const lastAt = Math.max(0, Math.round(Number(record?.lastAt || lastCp?.atMs || 0)));
  const cycleStartMs = Math.max(0, Math.round(Number(record?.cycleStartMs || 0)));
  const cycleKey = buildCycleKey({
    cycleKey: record?.cycleKey,
    id: bucketRecordId,
    resetTimeMs,
    cycleStartMs,
    lastAt,
    checkpoints
  });

  const confidence = (
    record?.confidence === 'high' ||
    record?.confidence === 'medium' ||
    record?.confidence === 'low'
  ) ? record.confidence : 'unknown';

  return {
    cycle_key: cycleKey,
    bucket_record_id: bucketRecordId,
    account_email: accountEmail,
    pool_key: poolKey,
    bucket_id: bucketId,
    group_name: redactCredentialText(record?.group || record?.groupName || ''),
    window_name: windowName,
    active: record?.active === true ? 1 : 0,
    cycle_start_ms: cycleStartMs,
    reset_time_ms: resetTimeMs,
    last_at: lastAt,
    fraction,
    checkpoint_count: checkpoints.length > 0 ? checkpoints.length : Math.max(0, Math.round(Number(record?.checkpointCount || 0))),
    has_remote_gap: record?.hasRemoteGap ? 1 : 0,
    remote_gap_locked: record?.remoteGapLocked ? 1 : 0,
    has_byok_overlap: (record?.hasByokOverlap || Number(record?.byokExcludedRequests || 0) > 0) ? 1 : 0,
    byok_excluded_requests: Math.max(0, Math.round(Number(record?.byokExcludedRequests || 0))),
    byok_excluded_cost_usd: toFiniteOrNull(record?.byokExcludedCostUsd),
    observed_cost_usd: toFiniteOrNull(record?.observedCostUsd),
    observed_tokens: toFiniteOrNull(record?.observedTokens) !== null ? Math.round(Number(record.observedTokens)) : null,
    observed_requests: toFiniteOrNull(record?.observedRequests) !== null ? Math.round(Number(record.observedRequests)) : null,
    unpriced_requests: Math.max(0, Math.round(Number(record?.unpricedRequests || 0))),
    estimate_usd: toFiniteOrNull(record?.estimateUsd),
    usd_per_pct: toFiniteOrNull(record?.usdPerPct),
    remaining_usd: toFiniteOrNull(record?.remainingUsd),
    estimate_tokens: toFiniteOrNull(record?.estimateTokens) !== null ? Math.round(Number(record.estimateTokens)) : null,
    remaining_tokens: toFiniteOrNull(record?.remainingTokens) !== null ? Math.round(Number(record.remainingTokens)) : null,
    confidence,
    rebound_count: Math.max(0, Math.round(Number(record?.reboundCount || 0))),
    active_ms: toFiniteOrNull(record?.activeMs) !== null && Number(record.activeMs) >= 0
      ? Math.round(Number(record.activeMs))
      : null,
    burn_basis: (record?.burnBasis === 'active' || record?.burnBasis === 'checkpoint') ? record.burnBasis : 'none',
    burn_pct_per_hour: toFiniteOrNull(record?.burnPctPerHour),
    burn_usd_per_hour: toFiniteOrNull(record?.burnUsdPerHour),
    estimated_hours_to_deplete: toFiniteOrNull(record?.estimatedHoursToDeplete),
    cal_version: Number(record?.calVersion || CALIBRATION_VERSION),
    checkpoints_json: checkpoints.length > 0 ? JSON.stringify(safeQuotaPayload(checkpoints)) : null,
    point_count: checkpoints.length,
    updated_at: Math.round(Number(now || Date.now()))
  };
}

const UPSERT_CYCLE_SQL = `
  INSERT OR REPLACE INTO quota_cycles (
    cycle_key, bucket_record_id, account_email, pool_key, bucket_id, group_name,
    window_name, active, cycle_start_ms, reset_time_ms, last_at, fraction,
    checkpoint_count, has_remote_gap, remote_gap_locked,
    has_byok_overlap, byok_excluded_requests, byok_excluded_cost_usd,
    observed_cost_usd, observed_tokens, observed_requests, unpriced_requests,
    estimate_usd, usd_per_pct, remaining_usd, estimate_tokens, remaining_tokens,
    confidence, rebound_count, active_ms, burn_basis, burn_pct_per_hour, burn_usd_per_hour,
    estimated_hours_to_deplete, cal_version
  ) VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?
  )
`;

const UPSERT_DETAIL_SQL = `
  INSERT OR REPLACE INTO quota_cycle_details (
    cycle_key, checkpoints_json, point_count, updated_at
  ) VALUES (?, ?, ?, ?)
`;

function bindAndUpsertCycle(stmtCycle, stmtDetail, params) {
  stmtCycle.run(
    params.cycle_key,
    params.bucket_record_id,
    params.account_email,
    params.pool_key,
    params.bucket_id,
    params.group_name,
    params.window_name,
    params.active,
    params.cycle_start_ms,
    params.reset_time_ms,
    params.last_at,
    params.fraction,
    params.checkpoint_count,
    params.has_remote_gap,
    params.remote_gap_locked,
    params.has_byok_overlap,
    params.byok_excluded_requests,
    params.byok_excluded_cost_usd,
    params.observed_cost_usd,
    params.observed_tokens,
    params.observed_requests,
    params.unpriced_requests,
    params.estimate_usd,
    params.usd_per_pct,
    params.remaining_usd,
    params.estimate_tokens,
    params.remaining_tokens,
    params.confidence,
    params.rebound_count,
    params.active_ms,
    params.burn_basis,
    params.burn_pct_per_hour,
    params.burn_usd_per_hour,
    params.estimated_hours_to_deplete,
    params.cal_version
  );
  if (params.checkpoints_json !== null && stmtDetail) {
    stmtDetail.run(
      params.cycle_key,
      params.checkpoints_json,
      params.point_count,
      params.updated_at
    );
  }
}

export function dbRowToCycleEntry(row, { freshnessMinutes = 10, now = Date.now(), checkpoints = null } = {}) {
  if (!row || typeof row !== 'object') return null;
  const fraction = quotaSampleFraction(row);
  if (fraction === null) return null;
  const lastAt = Number(row.last_at || 0);
  const resetTimeMs = Number(row.reset_time_ms || 0);
  const cycleStartMs = Number(row.cycle_start_ms || 0);
  const ageMinutes = lastAt > 0 ? (now - lastAt) / 60000 : Infinity;
  const isWindowReset = resetTimeMs > 0 && now >= resetTimeMs;
  const active = Number(row.active) === 1;
  const fresh = active && !isWindowReset && Number.isFinite(ageMinutes) && ageMinutes >= -5 && ageMinutes <= freshnessMinutes;
  const poolKey = row.pool_key === '3p' ? '3p' : 'gemini';
  const windowName = row.window_name === 'weekly' ? 'weekly' : '5h';
  const confidence = (
    row.confidence === 'high' ||
    row.confidence === 'medium' ||
    row.confidence === 'low'
  ) ? row.confidence : 'unknown';

  const entry = {
    cycleKey: String(row.cycle_key || ''),
    id: String(row.bucket_record_id || ''),
    accountEmail: String(row.account_email || ''),
    poolKey,
    poolLabel: getQuotaPoolLabel(poolKey),
    bucketId: String(row.bucket_id || ''),
    group: String(row.group_name || ''),
    window: windowName,
    active,
    fraction,
    remainingPct: Number((fraction * 100).toFixed(2)),
    usedPct: Number(((1 - fraction) * 100).toFixed(2)),
    cycleStartMs: cycleStartMs > 0 ? cycleStartMs : null,
    lastAt,
    resetTimeMs,
    ageMinutes: Number.isFinite(ageMinutes) ? Number(ageMinutes.toFixed(1)) : null,
    fresh,
    checkpointCount: Number(row.checkpoint_count || 0),
    hasRemoteGap: Number(row.has_remote_gap) === 1,
    remoteGapLocked: Number(row.remote_gap_locked) === 1,
    hasByokOverlap: Number(row.has_byok_overlap) === 1 || Number(row.byok_excluded_requests || 0) > 0,
    byokExcludedRequests: Math.max(0, Math.round(Number(row.byok_excluded_requests || 0))),
    byokExcludedCostUsd: toFiniteOrNull(row.byok_excluded_cost_usd),
    observedCostUsd: toFiniteOrNull(row.observed_cost_usd),
    observedTokens: toFiniteOrNull(row.observed_tokens),
    observedRequests: toFiniteOrNull(row.observed_requests),
    unpricedRequests: Number(row.unpriced_requests || 0),
    estimateUsd: toFiniteOrNull(row.estimate_usd),
    usdPerPct: toFiniteOrNull(row.usd_per_pct),
    remainingUsd: toFiniteOrNull(row.remaining_usd),
    estimateTokens: toFiniteOrNull(row.estimate_tokens),
    remainingTokens: toFiniteOrNull(row.remaining_tokens),
    confidence,
    reboundCount: Number(row.rebound_count || 0),
    activeMs: toFiniteOrNull(row.active_ms),
    burnBasis: (row.burn_basis === 'active' || row.burn_basis === 'checkpoint') ? row.burn_basis : 'none',
    burnPctPerHour: toFiniteOrNull(row.burn_pct_per_hour),
    burnUsdPerHour: toFiniteOrNull(row.burn_usd_per_hour),
    estimatedHoursToDeplete: toFiniteOrNull(row.estimated_hours_to_deplete),
    calVersion: Number(row.cal_version || CALIBRATION_VERSION)
  };
  entry.isIdle = isIdleQuotaCycle(entry);
  if (Array.isArray(checkpoints)) {
    entry.checkpoints = checkpoints;
  }
  return entry;
}

function dbRowToSamplerRecord(row, checkpointsJson) {
  const checkpoints = parseCheckpointsJson(checkpointsJson);
  return {
    cycleKey: String(row.cycle_key || ''),
    id: String(row.bucket_record_id || ''),
    active: Number(row.active) === 1,
    bucketId: String(row.bucket_id || ''),
    group: String(row.group_name || ''),
    window: row.window_name === 'weekly' ? 'weekly' : '5h',
    cycleStartMs: Number(row.cycle_start_ms || 0),
    lastAt: Number(row.last_at || 0),
    resetTimeMs: Number(row.reset_time_ms || 0),
    fraction: quotaSampleFraction(row),
    checkpoints,
    ...(Number(row.has_remote_gap) === 1 ? { hasRemoteGap: true } : {}),
    ...(Number(row.remote_gap_locked) === 1 ? { remoteGapLocked: true } : {}),
    ...(Number(row.has_byok_overlap) === 1 || Number(row.byok_excluded_requests || 0) > 0 ? { hasByokOverlap: true } : {}),
    ...(Number(row.byok_excluded_requests || 0) > 0 ? { byokExcludedRequests: Number(row.byok_excluded_requests) } : {}),
    ...(toFiniteOrNull(row.byok_excluded_cost_usd) !== null ? { byokExcludedCostUsd: Number(row.byok_excluded_cost_usd) } : {}),
    ...(toFiniteOrNull(row.observed_cost_usd) !== null ? {
      observedCostUsd: Number(row.observed_cost_usd),
      observedTokens: Number(row.observed_tokens || 0),
      observedRequests: Number(row.observed_requests || 0),
      ...(Number(row.unpriced_requests || 0) > 0 ? { unpricedRequests: Number(row.unpriced_requests) } : {}),
      estimateUsd: toFiniteOrNull(row.estimate_usd),
      usdPerPct: toFiniteOrNull(row.usd_per_pct),
      remainingUsd: toFiniteOrNull(row.remaining_usd),
      estimateTokens: toFiniteOrNull(row.estimate_tokens),
      remainingTokens: toFiniteOrNull(row.remaining_tokens),
      confidence: row.confidence || 'unknown'
    } : {}),
    reboundCount: Number(row.rebound_count || 0),
    activeMs: toFiniteOrNull(row.active_ms),
    burnBasis: (row.burn_basis === 'active' || row.burn_basis === 'checkpoint') ? row.burn_basis : 'none',
    burnPctPerHour: toFiniteOrNull(row.burn_pct_per_hour),
    burnUsdPerHour: toFiniteOrNull(row.burn_usd_per_hour),
    estimatedHoursToDeplete: toFiniteOrNull(row.estimated_hours_to_deplete),
    calVersion: Number(row.cal_version || CALIBRATION_VERSION)
  };
}

function collapseTimelineEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const sorted = entries
    .map((e) => ({
      email: typeof e?.email === 'string' && !detectCredentialLabel(e.email) ? e.email.trim().toLowerCase() : '',
      sinceMs: Number(e?.sinceMs)
    }))
    .filter((e) => e.email && e.email.includes('@') && Number.isFinite(e.sinceMs) && e.sinceMs >= 0)
    .sort((a, b) => a.sinceMs - b.sinceMs);
  const out = [];
  for (const item of sorted) {
    if (out.length === 0 || out[out.length - 1].email !== item.email) {
      out.push(item);
    }
  }
  return out.slice(-MAX_TIMELINE_ENTRIES);
}

function preloadLegacyFilesIfNeeded(db, opts = {}) {
  if (getMeta(db, 'migrated_legacy_json')) {
    return null;
  }
  const { samplesPath, timelinePath } = getLegacyQuotaJsonPaths(opts);
  let legacyCycles = [];
  if (samplesPath && existsSync(samplesPath)) {
    try {
      const raw = readFileSyncWithRetry(samplesPath);
      if (raw !== null) {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (Array.isArray(parsed)) legacyCycles = parsed;
      }
    } catch {
      legacyCycles = [];
    }
  }
  let legacyTimeline = [];
  if (timelinePath && existsSync(timelinePath)) {
    try {
      const raw = readFileSyncWithRetry(timelinePath);
      if (raw !== null) {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        legacyTimeline = collapseTimelineEntries(parsed);
      }
    } catch {
      legacyTimeline = [];
    }
  }
  return { legacyCycles, legacyTimeline };
}

function migrateLegacyFilesIntoOpenDb(db, opts = {}, now = Date.now(), { inTransaction = false, preloaded = undefined } = {}) {
  if (getMeta(db, 'migrated_legacy_json')) {
    return { migrated: false, importedCycles: 0, skippedGhosts: 0 };
  }
  const loaded = preloaded !== undefined ? preloaded : preloadLegacyFilesIfNeeded(db, opts);
  if (!loaded) {
    return { migrated: false, importedCycles: 0, skippedGhosts: 0 };
  }
  const { legacyCycles, legacyTimeline } = loaded;

  const runBody = () => {
    // 事务内二次检查：彻底杜绝 Sidecar 与 MCP 并发首次建库重复迁移回写旧记录
    if (getMeta(db, 'migrated_legacy_json')) {
      return { migrated: false, importedCycles: 0, skippedGhosts: 0 };
    }
    let importedCycles = 0;
    let skippedGhosts = 0;
    const stmtCycle = db.prepare(UPSERT_CYCLE_SQL);
    const stmtDetail = db.prepare(UPSERT_DETAIL_SQL);
    for (const item of legacyCycles) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) continue;
      // 跳过历史遗留的已归档 100% 空转滑动幽灵记录
      if (item.active !== true && isIdleQuotaCycle(item)) {
        skippedGhosts += 1;
        continue;
      }
      // 使用 v2 无偏净分段算法重算历史周期校准结果
      const cal = analyzeQuotaCycle(item, { now: Number(item.lastAt || now) });
      const enriched = {
        ...item,
        cycleStartMs: cal.cycleStartMs,
        hasRemoteGap: cal.hasRemoteGap,
        remoteGapLocked: cal.remoteGapLocked,
        reboundCount: cal.reboundCount,
        activeMs: cal.activeMs,
        burnBasis: cal.burnBasis,
        burnPctPerHour: cal.burnPctPerHour,
        burnUsdPerHour: cal.burnUsdPerHour,
        estimatedHoursToDeplete: cal.estimatedHoursToDeplete,
        calVersion: CALIBRATION_VERSION,
        ...(cal.observedCostUsd !== null ? {
          observedCostUsd: cal.observedCostUsd,
          observedTokens: cal.observedTokens,
          observedRequests: cal.observedRequests,
          unpricedRequests: cal.unpricedRequests,
          estimateUsd: cal.estimateUsd,
          usdPerPct: cal.usdPerPct,
          remainingUsd: cal.remainingUsd,
          estimateTokens: cal.estimateTokens,
          remainingTokens: cal.remainingTokens,
          confidence: cal.confidence
        } : {})
      };
      const params = normalizeRecordToDbParams(enriched, { now });
      bindAndUpsertCycle(stmtCycle, stmtDetail, params);
      writeLiveSample(db, item);
      importedCycles += 1;
    }

    if (legacyTimeline.length > 0) {
      const stmtTl = db.prepare('INSERT OR IGNORE INTO account_timeline (since_ms, email) VALUES (?, ?)');
      for (const entry of legacyTimeline) {
        stmtTl.run(Math.round(entry.sinceMs), entry.email);
      }
    }

    const observation = quotaObservation(legacyCycles.at(-1)?.quotaObservation);
    if (observation) setMeta(db, 'quota_observation', JSON.stringify(observation));
    setMeta(db, 'migrated_legacy_json', String(Math.round(now)));
    return { migrated: true, importedCycles, skippedGhosts };
  };

  if (inTransaction) {
    return runBody();
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    const res = runBody();
    db.exec('COMMIT;');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* noop */ }
    throw err;
  }
}

/**
 * 在 Sidecar 启动或显式调用时，若存在旧版 quota-samples.json 且尚未建库，则一次性迁移至 db/quota.db
 */
export function migrateLegacyQuotaStoreIfNeeded({ dataDir, appDataDir, now = Date.now(), hotRetentionDays = HOT_RETENTION_DAYS } = {}) {
  const { samplesPath, timelinePath } = getLegacyQuotaJsonPaths({ dataDir, appDataDir });
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  const hasLegacy = (samplesPath && existsSync(samplesPath)) || (timelinePath && existsSync(timelinePath));
  if (!hasLegacy && !existsSync(hotPath)) {
    return { migrated: false, importedCycles: 0, skippedGhosts: 0, rolledOut: 0 };
  }
  let db = null;
  try {
    db = openWritableDb(hotPath, { journalMode: 'WAL', includeTimeline: true });
    const res = migrateLegacyFilesIntoOpenDb(db, { dataDir, appDataDir }, now);
    let rolledOut = 0;
    if (res.migrated && res.importedCycles > 0) {
      try {
        const roll = rolloverColdCyclesOnOpenDb(db, { dataDir, appDataDir, now, hotRetentionDays, force: true });
        rolledOut = roll.movedCount;
      } catch {
        // Fail-Open：冷库滚存异常不影响已完成提交的热库迁移结果
      }
    }
    return { ...res, rolledOut };
  } catch {
    return { migrated: false, importedCycles: 0, skippedGhosts: 0, rolledOut: 0 };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 将热库中超过 hotRetentionDays（默认 400 天）的已归档周期按年切分迁移至 quota-archive-YYYY.db，并增量回收热库页空间
 */
function rolloverColdCyclesOnOpenDb(hotDb, { dataDir, appDataDir, now = Date.now(), hotRetentionDays = HOT_RETENTION_DAYS, force = false } = {}) {
  const cutoffMs = Math.round(now - Math.max(1, Number(hotRetentionDays || HOT_RETENTION_DAYS)) * 24 * 3600 * 1000);
  if (!force) {
    const lastRollover = Number(getMeta(hotDb, 'last_rollover_at') || 0);
    if (lastRollover > 0 && now - lastRollover < ROLLOVER_INTERVAL_MS) {
      return { skipped: true, movedCount: 0, years: [] };
    }
  }

  const expiredRows = hotDb.prepare(`
    SELECT c.*, d.checkpoints_json, d.point_count, d.updated_at
    FROM quota_cycles c
    LEFT JOIN quota_cycle_details d ON d.cycle_key = c.cycle_key
    WHERE c.active = 0
      AND (CASE WHEN c.reset_time_ms >= c.last_at THEN c.reset_time_ms ELSE c.last_at END) > 0
      AND (CASE WHEN c.reset_time_ms >= c.last_at THEN c.reset_time_ms ELSE c.last_at END) < ?
  `).all(cutoffMs);

  if (!expiredRows.length) {
    setMeta(hotDb, 'last_rollover_at', String(Math.round(now)));
    return { skipped: false, movedCount: 0, years: [] };
  }

  const byYear = new Map();
  for (const row of expiredRows) {
    const refMs = Math.max(Number(row.reset_time_ms || 0), Number(row.last_at || 0));
    const year = new Date(refMs).getUTCFullYear();
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push(row);
  }

  const movedKeys = [];
  const touchedYears = [];
  let firstError = null;
  for (const [year, rows] of byYear.entries()) {
    const archivePath = getQuotaArchiveDbPath(year, { dataDir, appDataDir });
    let archDb = null;
    try {
      // 冷归档库极少写入，使用 DELETE 日志模式保持单文件零 -wal/-shm 附属文件
      archDb = openWritableDb(archivePath, { journalMode: 'DELETE', includeTimeline: false });
      const yearKeys = [];
      archDb.exec('BEGIN IMMEDIATE;');
      try {
        const stmtCycle = archDb.prepare(UPSERT_CYCLE_SQL);
        const stmtDetail = archDb.prepare(UPSERT_DETAIL_SQL);
        for (const r of rows) {
          checkQuotaIdentifiers(r.cycle_key, r.bucket_record_id, r.account_email, r.pool_key, r.bucket_id, r.window_name, r.confidence);
          stmtCycle.run(
            r.cycle_key, r.bucket_record_id, r.account_email, r.pool_key, r.bucket_id, redactCredentialText(r.group_name),
            r.window_name, 0, r.cycle_start_ms, r.reset_time_ms, r.last_at, r.fraction,
            r.checkpoint_count, r.has_remote_gap, r.remote_gap_locked,
            Number(r.has_byok_overlap || 0), Number(r.byok_excluded_requests || 0), toFiniteOrNull(r.byok_excluded_cost_usd),
            r.observed_cost_usd, r.observed_tokens, r.observed_requests, r.unpriced_requests,
            r.estimate_usd, r.usd_per_pct, r.remaining_usd, r.estimate_tokens, r.remaining_tokens,
            r.confidence, r.rebound_count,
            toFiniteOrNull(r.active_ms),
            (r.burn_basis === 'active' || r.burn_basis === 'checkpoint') ? r.burn_basis : 'none',
            r.burn_pct_per_hour, r.burn_usd_per_hour,
            r.estimated_hours_to_deplete, r.cal_version
          );
          if (typeof r.checkpoints_json === 'string' && r.checkpoints_json) {
            const details = safeQuotaPayload(JSON.parse(r.checkpoints_json));
            stmtDetail.run(r.cycle_key, JSON.stringify(details), Number(r.point_count || 0), Number(r.updated_at || now));
          }
          yearKeys.push(String(r.cycle_key));
        }
        archDb.exec('COMMIT;');
        movedKeys.push(...yearKeys);
        touchedYears.push(year);
      } catch (err) {
        try { archDb.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
    } catch (err) {
      if (!firstError) firstError = err;
    } finally {
      try { archDb?.close(); } catch { /* noop */ }
    }
  }

  let deletedCount = 0;
  if (movedKeys.length > 0 || !firstError) {
    hotDb.exec('BEGIN IMMEDIATE;');
    try {
      if (movedKeys.length > 0) {
        const delCycle = hotDb.prepare('DELETE FROM quota_cycles WHERE cycle_key = ? AND active = 0');
        const delDetail = hotDb.prepare('DELETE FROM quota_cycle_details WHERE cycle_key = ?');
        for (const k of movedKeys) {
          const info = delCycle.run(k);
          if (Number(info?.changes || 0) > 0) {
            delDetail.run(k);
            deletedCount += 1;
          }
        }
      }
      // 仅在全部年份冷库滚存零错误完成后推进 24h 节流时间戳，否则允许下次自动重试
      if (!firstError) {
        setMeta(hotDb, 'last_rollover_at', String(Math.round(now)));
      }
      hotDb.exec('COMMIT;');
    } catch (err) {
      try { hotDb.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
    if (deletedCount > 0) {
      try {
        hotDb.exec('PRAGMA incremental_vacuum(64);');
        hotDb.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // Fail-Open：增量回收失败不影响数据一致性
      }
    }
  }

  if (firstError) {
    throw firstError;
  }

  return { skipped: false, movedCount: deletedCount, years: touchedYears };
}

export function rolloverColdQuotaCycles({ dataDir, appDataDir, now = Date.now(), hotRetentionDays = HOT_RETENTION_DAYS } = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  if (!existsSync(hotPath)) return { skipped: true, movedCount: 0, years: [] };
  let db = null;
  try {
    db = openWritableDb(hotPath, { journalMode: 'WAL', includeTimeline: true });
    return rolloverColdCyclesOnOpenDb(db, { dataDir, appDataDir, now, hotRetentionDays, force: true });
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

export function readAccountTimelineFromStore({ dataDir, appDataDir } = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  if (!existsSync(hotPath)) return null;
  let db = null;
  try {
    db = openReadOnlyDb(hotPath);
    if (!db) return null;
    const rows = db.prepare('SELECT email, since_ms FROM account_timeline ORDER BY since_ms ASC').all();
    return collapseTimelineEntries(rows.map((r) => ({ email: r.email, sinceMs: r.since_ms })));
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * O(1) 读取持久化的个人 Gemini API Key（BYOK）状态（未建库时返回 null）
 */
export function readByokStateFromStore({ dataDir, appDataDir } = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  if (!existsSync(hotPath)) return null;
  let db = null;
  try {
    db = openReadOnlyDb(hotPath);
    if (!db) return null;
    return readByokStateFromDb(db);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

export function readByokTimelineFromStore({ dataDir, appDataDir } = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  if (!existsSync(hotPath)) return null;
  let db = null;
  try {
    db = openReadOnlyDb(hotPath);
    if (!db) return null;
    return readByokTimelineFromDb(db);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 持久化记录个人 Gemini API Key（BYOK）状态与状态切换时间轴（零凭证，仅存布尔态与时间戳）
 */
export function recordByokStateInStore(active, { source = '', dataDir, appDataDir, now = Date.now() } = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  let db = null;
  try {
    db = openWritableDb(hotPath, { journalMode: 'WAL', includeTimeline: true });
    const preloaded = preloadLegacyFilesIfNeeded(db, { dataDir, appDataDir });
    db.exec('BEGIN IMMEDIATE;');
    try {
      migrateLegacyFilesIntoOpenDb(db, { dataDir, appDataDir }, now, { inTransaction: true, preloaded });
      const res = recordByokStateOnOpenDb(db, Boolean(active), { source, now });
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

export function recordAccountSwitchInStore(email, { dataDir, appDataDir, now = Date.now(), knownAccountCount = 0 } = {}) {
  const norm = typeof email === 'string' && !detectCredentialLabel(email) ? email.trim().toLowerCase() : '';
  if (!norm || !norm.includes('@')) {
    return readAccountTimelineFromStore({ dataDir, appDataDir }) || [];
  }
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  let db = null;
  try {
    db = openWritableDb(hotPath, { journalMode: 'WAL', includeTimeline: true });
    const preloaded = preloadLegacyFilesIfNeeded(db, { dataDir, appDataDir });
    db.exec('BEGIN IMMEDIATE;');
    try {
      migrateLegacyFilesIntoOpenDb(db, { dataDir, appDataDir }, now, { inTransaction: true, preloaded });
      const timeline = recordAccountSwitchOnOpenDb(db, norm, { now, knownAccountCount });
      db.exec('COMMIT;');
      return timeline;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function recordAccountSwitchOnOpenDb(db, normEmail, { now = Date.now(), knownAccountCount = 0 } = {}) {
  checkQuotaIdentifiers(normEmail);
  const rows = db.prepare('SELECT email, since_ms FROM account_timeline ORDER BY since_ms ASC').all();
  let timeline = collapseTimelineEntries(rows.map((r) => ({ email: r.email, sinceMs: r.since_ms })));
  const ts = Number.isFinite(Number(now)) ? Math.round(Number(now)) : Date.now();
  if (timeline.length === 0) {
    const sinceMs = Number(knownAccountCount) > 1 ? ts : 0;
    db.prepare('INSERT OR REPLACE INTO account_timeline (since_ms, email) VALUES (?, ?)').run(sinceMs, normEmail);
    return [{ email: normEmail, sinceMs }];
  }
  const last = timeline[timeline.length - 1];
  if (last.email === normEmail) {
    return timeline;
  }
  const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
  db.prepare('INSERT OR REPLACE INTO account_timeline (since_ms, email) VALUES (?, ?)').run(sinceMs, normEmail);
  timeline.push({ email: normEmail, sinceMs });
  if (timeline.length > MAX_TIMELINE_ENTRIES) {
    const keepFrom = timeline[timeline.length - MAX_TIMELINE_ENTRIES].sinceMs;
    db.prepare('DELETE FROM account_timeline WHERE since_ms < ?').run(keepFrom);
    timeline = timeline.slice(-MAX_TIMELINE_ENTRIES);
  }
  return timeline;
}

/**
 * 事务内为采样器加载活跃周期 + 各目标桶最近候选周期，并提交本轮更新与冷热按年滚存（O(1) 恒定耗时）
 */
export function runQuotaSamplerTransaction(
  { dataDir, appDataDir, bucketIds = [], now = Date.now(), hotRetentionDays = HOT_RETENTION_DAYS } = {},
  updaterFn
) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  let db = null;
  try {
    db = openWritableDb(hotPath, { journalMode: 'WAL', includeTimeline: true });
    const preloaded = preloadLegacyFilesIfNeeded(db, { dataDir, appDataDir });

    let upserts = [];
    // 整个 Read-Modify-Write（迁移双检 + 读活跃/近邻行 + 切号时间轴 + updaterFn + 落盘）原子包裹在单次 IMMEDIATE 事务内
    db.exec('BEGIN IMMEDIATE;');
    try {
      migrateLegacyFilesIntoOpenDb(db, { dataDir, appDataDir }, now, { inTransaction: true, preloaded });

      const activeRows = db.prepare(`
        SELECT c.*, d.checkpoints_json, m.value AS live_sample
        FROM quota_cycles c
        LEFT JOIN quota_cycle_details d ON d.cycle_key = c.cycle_key
        LEFT JOIN schema_meta m ON m.key = 'live_' || c.bucket_id
        WHERE c.active = 1
        ORDER BY c.last_at DESC
      `).all();

      const byKey = new Map();
      for (const r of activeRows) {
        const record = dbRowToSamplerRecord(r, r.checkpoints_json);
        if (r.live_sample != null) {
          try { record.liveSample = JSON.parse(r.live_sample); } catch { /* 新采样可修复损坏的快照 */ }
        }
        byKey.set(String(r.cycle_key), record);
      }

      const recentByBucketStmt = db.prepare(`
        SELECT c.*, d.checkpoints_json
        FROM quota_cycles c
        LEFT JOIN quota_cycle_details d ON d.cycle_key = c.cycle_key
        WHERE c.bucket_record_id = ?
        ORDER BY c.active DESC, c.last_at DESC
        LIMIT 4
      `);
      for (const bid of bucketIds) {
        if (typeof bid !== 'string' || !bid) continue;
        for (const r of recentByBucketStmt.all(bid)) {
          const key = String(r.cycle_key);
          if (!byKey.has(key)) {
            byKey.set(key, dbRowToSamplerRecord(r, r.checkpoints_json));
          }
        }
      }

      const knownEmailRows = db.prepare("SELECT DISTINCT account_email FROM quota_cycles WHERE account_email != ''").all();
      const knownEmails = new Set(knownEmailRows.map((r) => String(r.account_email).toLowerCase()).filter(Boolean));
      const timelineRows = db.prepare('SELECT email, since_ms FROM account_timeline ORDER BY since_ms ASC').all();
      const initialTimeline = collapseTimelineEntries(timelineRows.map((r) => ({ email: r.email, sinceMs: r.since_ms })));
      const initialUsageRhythm = readUsageRhythmFromDb(db);
      const initialByokState = readByokStateFromDb(db);
      const initialByokTimeline = readByokTimelineFromDb(db);

      const result = updaterFn({
        workingRecords: Array.from(byKey.values()),
        lastObservation: readQuotaObservation(db),
        knownEmails,
        timeline: initialTimeline,
        byokState: initialByokState,
        byokTimeline: initialByokTimeline,
        usageRhythm: initialUsageRhythm,
        recordAccountSwitch: (normEmail, knownCount) =>
          recordAccountSwitchOnOpenDb(db, normEmail, { now, knownAccountCount: knownCount }),
        recordByokState: (active, source = '') =>
          recordByokStateOnOpenDb(db, Boolean(active), { source, now })
      });

      if (result?.superseded) {
        db.exec('COMMIT;');
        return { path: hotPath, records: [], superseded: true };
      }
      const observation = quotaObservation(result?.observation);
      if (observation) setMeta(db, 'quota_observation', JSON.stringify(observation));
      upserts = Array.isArray(result?.upserts) ? result.upserts : [];
      const deleteKeys = Array.isArray(result?.deleteKeys) ? result.deleteKeys : [];
      const archiveKeys = Array.isArray(result?.archiveKeys) ? result.archiveKeys : [];
      const nextUsageRhythm = result?.usageRhythm && typeof result.usageRhythm === 'object'
        ? result.usageRhythm
        : null;

      if (archiveKeys.length > 0) {
        const stmtArch = db.prepare('UPDATE quota_cycles SET active = 0 WHERE cycle_key = ?');
        for (const k of archiveKeys) {
          stmtArch.run(k);
        }
      }
      if (deleteKeys.length > 0) {
        const stmtDelCycle = db.prepare('DELETE FROM quota_cycles WHERE cycle_key = ?');
        const stmtDelDetail = db.prepare('DELETE FROM quota_cycle_details WHERE cycle_key = ?');
        for (const k of deleteKeys) {
          stmtDelCycle.run(k);
          stmtDelDetail.run(k);
        }
      }
      if (upserts.length > 0) {
        const stmtCycle = db.prepare(UPSERT_CYCLE_SQL);
        const stmtDetail = db.prepare(UPSERT_DETAIL_SQL);
        for (const rec of upserts) {
          const params = normalizeRecordToDbParams(rec, { now });
          bindAndUpsertCycle(stmtCycle, stmtDetail, params);
        }
      }
      for (const record of result?.live || []) writeLiveSample(db, record);
      if (nextUsageRhythm) {
        setMeta(db, 'usage_rhythm_json', JSON.stringify(safeQuotaPayload(nextUsageRhythm)));
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }

    // 24h 节流自动把超 400 天的旧归档切分至按年冷库（与热库主提交 Fail-Open 隔离，冷库异常不影响采样成功）
    try {
      rolloverColdCyclesOnOpenDb(db, { dataDir, appDataDir, now, hotRetentionDays, force: false });
    } catch {
      // Fail-Open：冷库异常时 last_rollover_at 未推进，下次自动重试
    }

    return {
      path: hotPath,
      records: upserts
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * Hook 热路径只读摘要。自动提炼额外核对同一快照的检查点，防止旧版钳制后的摘要冒充真实余额。
 */
export function queryActiveQuotaFromStore({
  dataDir, appDataDir, freshnessMinutes = 10, now = Date.now(), verifySamples = false, forProtection = false
} = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  if (!existsSync(hotPath)) return null;
  let db = null;
  try {
    db = openReadOnlyDb(hotPath);
    if (!db) return null;
    const rows = db.prepare(`
      SELECT c.*, m.value AS live_sample ${verifySamples ? ', d.checkpoints_json' : ''} FROM quota_cycles c
      LEFT JOIN schema_meta m ON m.key = 'live_' || c.bucket_id
      ${verifySamples ? 'LEFT JOIN quota_cycle_details d ON d.cycle_key = c.cycle_key' : ''}
      WHERE c.active = 1
      ORDER BY c.last_at DESC
    `).all();

    const pickBySuffix = (suffix) => {
      for (const r of rows) {
        if (String(r.bucket_record_id || '').endsWith(suffix)) {
          if (verifySamples && (r.checkpoint_count !== 0 || r.checkpoints_json != null)) {
            const checkpoints = parseCheckpointsJson(r.checkpoints_json);
            if (!checkpoints.length || checkpoints.length !== r.checkpoint_count ||
                quotaSampleFraction({ checkpoints }) !== r.fraction) return null;
          }
          const entry = dbRowToCycleEntry(r, { freshnessMinutes, now });
          if (r.live_sample != null) {
            if (verifySamples && !r.checkpoint_count) return null;
            try { return applyLiveQuotaSample(entry, JSON.parse(r.live_sample), forProtection && !verifySamples); }
            catch { return null; }
          }
          // 旧库未保留最新值，热库有检查点也可能只是旧余额加新时间或钳制过的满额。
          if (verifySamples && entry) entry.needsOriginal = true;
          return entry;
        }
      }
      return null;
    };

    const fiveHour = pickBySuffix('::gemini-5h');
    const weekly = pickBySuffix('::gemini-weekly');
    const accountEmail = fiveHour?.accountEmail || weekly?.accountEmail || (rows[0]?.account_email ? String(rows[0].account_email) : '');
    const byok = readByokStateFromDb(db);

    return {
      available: Boolean(fiveHour || weekly),
      path: hotPath,
      engine: 'sqlite',
      accountEmail,
      fiveHour,
      weekly,
      byok
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function querySingleDbCycles(db, {
  bucketId = '',
  pool = '',
  window = '',
  accountEmail = '',
  fromMs = 0,
  includeCheckpoints = false,
  limit = 500,
  freshnessMinutes = 10,
  now = Date.now()
}) {
  const where = [];
  const params = [];

  if (bucketId) {
    where.push('LOWER(c.bucket_id) = ?');
    params.push(bucketId.toLowerCase());
  }
  if (pool && pool !== 'all') {
    where.push('c.pool_key = ?');
    params.push(pool);
  }
  if (window) {
    where.push('c.window_name = ?');
    params.push(window);
  }
  if (accountEmail === '__legacy__') {
    where.push("c.account_email = ''");
  } else if (accountEmail) {
    where.push('LOWER(c.account_email) = ?');
    params.push(accountEmail.toLowerCase());
  }
  if (fromMs > 0) {
    where.push('(c.active = 1 OR (CASE WHEN c.reset_time_ms >= c.last_at THEN c.reset_time_ms ELSE c.last_at END) >= ?)');
    params.push(Math.round(fromMs));
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const sql = includeCheckpoints
    ? `
      SELECT c.*, d.checkpoints_json
      FROM quota_cycles c
      LEFT JOIN quota_cycle_details d ON d.cycle_key = c.cycle_key
      ${whereSql}
      ORDER BY c.active DESC, c.last_at DESC
      LIMIT ?
    `
    : `
      SELECT c.*
      FROM quota_cycles c
      ${whereSql}
      ORDER BY c.active DESC, c.last_at DESC
      LIMIT ?
    `;
  params.push(limit);

  const rows = db.prepare(sql).all(...params);
  return rows.map((r) => dbRowToCycleEntry(r, {
    freshnessMinutes,
    now,
    checkpoints: includeCheckpoints ? parseCheckpointsJson(r.checkpoints_json) : null
  })).filter(Boolean);
}

/**
 * 查询跨周期摘要历史（30天/90天/1年全走热库 quota.db 索引；选「全部」或超 400 天自动按年合并冷归档库）
 */
export function queryQuotaHistoryFromStore({
  dataDir,
  appDataDir,
  bucketId = '',
  pool = '',
  window = '',
  accountEmail = '',
  rangeDays = 30,
  includeCheckpoints = false,
  limit = 500,
  freshnessMinutes = 10,
  now = Date.now()
} = {}) {
  const hotPath = getQuotaHotDbPath({ dataDir, appDataDir });
  if (!existsSync(hotPath)) return null;

  const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 500));
  const hasExplicitRange = rangeDays !== null && rangeDays !== undefined && typeof rangeDays !== 'boolean' && String(rangeDays).trim() !== '';
  const parsedRange = hasExplicitRange ? Number(rangeDays) : NaN;
  const safeRangeDays = Number.isFinite(parsedRange) && parsedRange >= 0
    ? Math.round(parsedRange)
    : 30;
  const fromMs = safeRangeDays > 0 ? Math.max(0, now - safeRangeDays * 24 * 3600 * 1000) : 0;
  const needArchives = safeRangeDays === 0 || safeRangeDays > HOT_RETENTION_DAYS;

  const accountsSet = new Set();
  const merged = new Map();
  let hotRowsCount = 0;
  let hotSizeBytes = 0;
  const archiveMeta = listQuotaArchiveFiles({ dataDir, appDataDir });
  let queriedArchiveYears = [];
  let usageRhythm = {};
  let byok = { active: false, detected: false, source: '', updatedAt: 0 };

  let hotDb = null;
  try {
    hotDb = openReadOnlyDb(hotPath);
    if (!hotDb) return null;

    usageRhythm = readUsageRhythmFromDb(hotDb);
    byok = readByokStateFromDb(hotDb);

    try { hotSizeBytes = statSync(hotPath).size; } catch { hotSizeBytes = 0; }
    try {
      const cntRow = hotDb.prepare('SELECT COUNT(*) AS cnt FROM quota_cycles').get();
      hotRowsCount = Number(cntRow?.cnt || 0);
    } catch {
      hotRowsCount = 0;
    }

    for (const r of hotDb.prepare("SELECT DISTINCT account_email FROM quota_cycles WHERE account_email != ''").all()) {
      accountsSet.add(String(r.account_email).toLowerCase());
    }

    const hotItems = querySingleDbCycles(hotDb, {
      bucketId,
      pool,
      window,
      accountEmail,
      fromMs,
      includeCheckpoints,
      limit: safeLimit,
      freshnessMinutes,
      now
    });
    for (const item of hotItems) {
      merged.set(item.cycleKey, item);
    }
  } catch {
    return null;
  } finally {
    try { hotDb?.close(); } catch { /* noop */ }
  }

  if (needArchives && archiveMeta.length > 0) {
    const minYear = fromMs > 0 ? new Date(fromMs).getUTCFullYear() : 0;
    for (const arch of archiveMeta) {
      if (minYear > 0 && arch.year < minYear) continue;
      let archDb = null;
      try {
        archDb = openReadOnlyDb(arch.path);
        if (!archDb) continue;
        queriedArchiveYears.push(arch.year);
        for (const r of archDb.prepare("SELECT DISTINCT account_email FROM quota_cycles WHERE account_email != ''").all()) {
          accountsSet.add(String(r.account_email).toLowerCase());
        }
        const archItems = querySingleDbCycles(archDb, {
          bucketId,
          pool,
          window,
          accountEmail,
          fromMs,
          includeCheckpoints,
          limit: safeLimit,
          freshnessMinutes,
          now
        });
        for (const item of archItems) {
          if (!merged.has(item.cycleKey)) {
            merged.set(item.cycleKey, item);
          }
        }
      } catch {
        // Fail-Open：单年冷库损坏不阻塞其余年份展示
      } finally {
        try { archDb?.close(); } catch { /* noop */ }
      }
    }
  }

  const cycles = Array.from(merged.values())
    .sort((a, b) => {
      const actDiff = (b.active ? 1 : 0) - (a.active ? 1 : 0);
      if (actDiff !== 0) return actDiff;
      return Number(b.lastAt || 0) - Number(a.lastAt || 0);
    })
    .slice(0, safeLimit);

  return {
    available: cycles.length > 0,
    path: hotPath,
    engine: 'sqlite',
    rangeDays: safeRangeDays,
    hotRetentionDays: HOT_RETENTION_DAYS,
    accounts: Array.from(accountsSet),
    usageRhythm,
    byok,
    cycles,
    storageStats: {
      engine: 'sqlite',
      hotRetentionDays: HOT_RETENTION_DAYS,
      hotRows: hotRowsCount,
      hotSizeBytes,
      archiveYears: archiveMeta.map((a) => a.year),
      queriedArchiveYears
    }
  };
}

/**
 * 按 cycleKey 按需读取单个周期的完整 checkpoints 轨迹明细（热库未命中自动穿透对应年份冷库）
 */
export function readQuotaCycleDetailFromStore(
  cycleKey,
  { dataDir, appDataDir, resetTimeMs = 0, lastAt = 0, freshnessMinutes = 10, now = Date.now() } = {}
) {
  const key = typeof cycleKey === 'string' ? cycleKey.trim() : '';
  if (!key) return { available: false, cycleKey: '', cycle: null, checkpoints: [] };

  const tryReadFromDb = (dbPath) => {
    if (!existsSync(dbPath)) return null;
    let db = null;
    try {
      db = openReadOnlyDb(dbPath);
      if (!db) return null;
      const row = db.prepare(`
        SELECT c.*, d.checkpoints_json
        FROM quota_cycles c
        LEFT JOIN quota_cycle_details d ON d.cycle_key = c.cycle_key
        WHERE c.cycle_key = ?
      `).get(key);
      if (!row) return null;
      const checkpoints = parseCheckpointsJson(row.checkpoints_json);
      const cycle = dbRowToCycleEntry(row, { freshnessMinutes, now, checkpoints });
      return { available: Boolean(cycle), cycleKey: key, cycle, checkpoints, ...(!cycle && { invalid: true }) };
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* noop */ }
    }
  };

  const hotRes = tryReadFromDb(getQuotaHotDbPath({ dataDir, appDataDir }));
  if (hotRes) return hotRes;

  const refMs = Math.max(Number(resetTimeMs || 0), Number(lastAt || 0));
  if (refMs > 0) {
    const guessedYear = new Date(refMs).getUTCFullYear();
    const guessedRes = tryReadFromDb(getQuotaArchiveDbPath(guessedYear, { dataDir, appDataDir }));
    if (guessedRes) return guessedRes;
  }

  for (const arch of listQuotaArchiveFiles({ dataDir, appDataDir })) {
    const res = tryReadFromDb(arch.path);
    if (res) return res;
  }

  return { available: false, cycleKey: key, cycle: null, checkpoints: [] };
}
