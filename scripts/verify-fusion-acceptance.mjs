/**
 * 天工融合 nanolize 五大治理机制端到端隔离实机验收脚本
 *
 * 输出符合 src/core/blueprint-acceptance.mjs 规范的 UTF-8 JSON 报告至：
 *   coverage/acceptance/fusion-acceptance.json
 * 并在 stdout 末尾独占一行输出：
 *   TG-ACCEPTANCE-V1 <报告原始字节SHA256>
 *
 * 设计红线：
 * - 全程使用独立临时目录、临时 HOME/USERPROFILE、临时 PLUGIN_DATA 与临时 TIANGONG_HOME，绝不读写本机真实数据目录
 * - 零静默假通过：任何断言失败均标为 failed 并以非零退出码结束
 * - 报告 summary 与 detail 严格脱敏，不含本机盘符绝对路径、凭据或 emoji
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  GUARD_RULE_CATALOG,
  getGuardRuleLabel,
  getGuardRuleMeta,
  listBlockingGuardRules
} from '../src/core/guard-rule-catalog.mjs';
import { queryCodegraphDependencies } from '../src/core/codegraph-query.mjs';
import { analyzeShardCoupling } from '../src/core/engineering-review.mjs';
import { readBlueprint } from '../src/core/blueprint.mjs';
import { buildFreshSessionPrompt } from '../src/core/blueprint-supervisor.mjs';
import { computeBlueprintWorkset } from '../src/core/session-health.mjs';
import { REPAIR_CAUSATION_NOTICE } from '../src/core/repair-convergence.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { redactCredentialText } from '../src/core/privacy-redact.mjs';
import {
  detectRedToGreenEvidence,
  recordPendingTestRun,
  recordTestFailureObservation,
  sealTestReceipt
} from '../src/core/test-receipts.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_REL_PATH = 'coverage/acceptance/fusion-acceptance.json';
const REPORT_ABS_PATH = join(REPO_ROOT, ...REPORT_REL_PATH.split('/'));
const DIST_HOOK_DISPATCH = join(REPO_ROOT, 'dist', 'hook-dispatch.mjs');
const DIST_BLUEPRINT_CLI = join(REPO_ROOT, 'dist', 'blueprint-cli.mjs');
const DIST_SIDEBAR_PANEL = join(REPO_ROOT, 'dist', 'sidebar-panel.js');
const DIST_SIDECAR = join(REPO_ROOT, 'dist', 'sidecar.mjs');
const EVAL_AB_SCRIPT = join(REPO_ROOT, 'scripts', 'eval-ab-effort.mjs');

const ROLES = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

function sleep(ms) {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function sanitizeDetail(raw, maxLen = 280) {
  let text = redactCredentialText(String(raw ?? ''));
  // 剔除任何盘符绝对路径、脱敏标记或 Unix 用户目录路径，防止触发 blueprint-acceptance 路径/凭据检查
  text = text
    .replace(/\[已脱敏:[^\]]*\]/g, '<redacted>')
    .replace(/[A-Za-z]:[\\/][^\s"'`<>()[\],;，；]+/g, '<path>')
    .replace(/\/(?:Users|home|tmp|var)\/[^\s"'`<>()[\],;，；]+/g, '<path>')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!text) text = 'ok';
  if (text.length > maxLen) {
    text = text.slice(0, maxLen - 1).trimEnd() + '…';
  }
  return text;
}

function decodeJsUnicodeEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fC-F]{2})/g, (_m, hi, lo) => {
      const code = ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00) + 0x10000;
      return String.fromCodePoint(code);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function makeIsolatedEnv(baseDir) {
  const profile = join(baseDir, 'profile');
  const appDataDir = join(profile, '.gemini', 'antigravity');
  const dataDir = join(appDataDir, 'plugin_data', 'tiangong');
  const tgHome = join(baseDir, 'tiangong-home');
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(tgHome, { recursive: true });

  const env = { ...process.env };
  env.HOME = profile;
  env.USERPROFILE = profile;
  env.PLUGIN_DATA = dataDir;
  env.TIANGONG_HOME = tgHome;
  env.TIANGONG_HOME_PER_DATA_DIR = '1';
  env.TIANGONG_TEST_SQLITE_SYNC = 'OFF';
  env.CLAUDE_CONFIG_DIR = join(baseDir, 'no-claude-config');
  env.ANTIGRAVITY_CDP_PORT_FILE = join(baseDir, 'no-cdp-port');
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.ANTIGRAVITY_APP_DATA_DIR;
  delete env.ANTIGRAVITY_PROJECT_ID;
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  return { env, profile, appDataDir, dataDir, tgHome };
}

function cleanGitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
}

function gitRun(cwd, ...args) {
  const res = spawnSync(
    'git',
    ['-C', cwd, '-c', 'user.name=Acceptance', '-c', 'user.email=accept@example.com', ...args],
    { encoding: 'utf8', env: cleanGitEnv(), windowsHide: true, timeout: 15000 }
  );
  if (res.status !== 0) {
    throw new Error(`git ${args[0] || ''} 失败 (exit=${res.status}): ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function initGitWorkspace(wsRoot) {
  mkdirSync(wsRoot, { recursive: true });
  gitRun(wsRoot, 'init', '-q');
  writeFileSync(join(wsRoot, 'api.txt'), 'v1\n', 'utf8');
  gitRun(wsRoot, 'add', '-A');
  gitRun(wsRoot, 'commit', '-m', 'init base');
}

function createHostFixture(baseDir, rootConvId, wsRoot) {
  const iso = makeIsolatedEnv(baseDir);
  initGitWorkspace(wsRoot);
  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles: ROLES } } } }), {
    dataDir: iso.dataDir
  });

  const dbPath = join(iso.appDataDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY,
        agent_name text,
        parent_conversation_id text,
        killed numeric,
        status text,
        last_modified_time datetime,
        project_id text DEFAULT '',
        workspace_uris text DEFAULT ''
      );
    `);
    db.prepare(`
      INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
      VALUES (?, '', '', 0, 'CASCADE_RUN_STATUS_IDLE', ?, 'acc-proj', ?)
    `).run(rootConvId, new Date().toISOString(), JSON.stringify([pathToFileURL(wsRoot).href]));
  } finally {
    db.close();
  }

  const logDir = (convId) => join(iso.appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir(rootConvId), { recursive: true });
  appendFileSync(
    join(logDir(rootConvId), 'transcript_full.jsonl'),
    JSON.stringify({
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: '<USER_REQUEST>\n执行融合实机验收\n</USER_REQUEST>'
    }) + '\n',
    'utf8'
  );

  const ensureMember = (name) => {
    const id = `${rootConvId}-${name}`;
    const conn = new DatabaseSync(dbPath);
    try {
      conn.prepare(`
        INSERT OR REPLACE INTO conversation_summaries
        (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
        VALUES (?, ?, ?, 1, 'CASCADE_RUN_STATUS_IDLE', ?, 'acc-proj', ?)
      `).run(id, name, rootConvId, new Date().toISOString(), JSON.stringify([pathToFileURL(wsRoot).href]));
    } finally {
      conn.close();
    }
    return id;
  };

  const recordReceipt = (memberName, toolName, toolArgs, content, model = ROLES.l1Core, extra = {}) => {
    const cid = memberName === rootConvId ? rootConvId : ensureMember(memberName);
    mkdirSync(logDir(cid), { recursive: true });
    const nowIso = new Date().toISOString();
    const rows = [
      { type: 'PLANNER_RESPONSE', created_at: nowIso, model, tool_calls: [{ name: toolName, args: toolArgs }] },
      { type: 'GENERIC', created_at: nowIso, status: 'DONE', content, ...extra }
    ];
    appendFileSync(
      join(logDir(cid), 'transcript_full.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
  };

  const writeFileAs = (memberName, relPath, text, model = ROLES.l1Core) => {
    const abs = join(wsRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, 'utf8');
    recordReceipt(memberName, 'write_file', { Path: abs }, 'Wrote file.', model);
  };

  const postReviewAs = (reviewerName, files, digest, verdictHeader, bodyLine = '审查依据：已完整核对目标文件与边界不变量。', model = ROLES.codeReviewer) => {
    for (const rel of files) {
      const abs = join(wsRoot, rel);
      const raw = readFileSync(abs, 'utf8');
      const total = Math.max(1, raw.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length);
      recordReceipt(reviewerName, 'read_file', { Path: abs }, `Showing lines 1-${total} of ${total}\n1: ok`, model);
    }
    recordReceipt(
      reviewerName,
      'post_message',
      { text: `TG-REVIEW ${digest} ${verdictHeader}\n${bodyLine}` },
      'Posted message.',
      model
    );
  };

  const failCmdAs = (memberName, cmd, model = ROLES.l1Core) => {
    recordReceipt(
      memberName,
      'run_command',
      { CommandLine: cmd },
      'Command exited with code 1.\nError: test failed',
      model,
      { exit_code: 1 }
    );
  };

  const runDistBlueprintCli = (args) => {
    if (!existsSync(DIST_BLUEPRINT_CLI)) {
      throw new Error('缺少编译产物 dist/blueprint-cli.mjs');
    }
    const res = spawnSync(
      process.execPath,
      [
        DIST_BLUEPRINT_CLI,
        ...args,
        '--workspace', wsRoot,
        '--conversation', rootConvId,
        '--data-dir', iso.dataDir,
        '--app-data-dir', iso.appDataDir
      ],
      { encoding: 'utf8', env: iso.env, windowsHide: true, timeout: 25000 }
    );
    let json = null;
    try {
      json = JSON.parse((res.stdout || '').trim());
    } catch {
      json = null;
    }
    return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '', json };
  };

  return {
    iso,
    wsRoot,
    rootConvId,
    writeFileAs,
    postReviewAs,
    failCmdAs,
    runDistBlueprintCli
  };
}

function buildCodegraphDb(wsRoot, relFiles, edges, { staleFiles = new Set() } = {}) {
  const cgDir = join(wsRoot, '.codegraph');
  mkdirSync(cgDir, { recursive: true });
  const dbPath = join(cgDir, 'codegraph.db');
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE files (path TEXT PRIMARY KEY, size INTEGER, modified_at INTEGER);
      CREATE TABLE nodes (id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE edges (source TEXT, target TEXT);
    `);
    const insFile = db.prepare('INSERT INTO files (path, size, modified_at) VALUES (?, ?, ?)');
    const insNode = db.prepare('INSERT INTO nodes (id, file_path) VALUES (?, ?)');
    const insEdge = db.prepare('INSERT INTO edges (source, target) VALUES (?, ?)');
    for (const rel of relFiles) {
      const st = statSync(join(wsRoot, rel));
      const isStale = staleFiles.has(rel);
      const size = isStale ? st.size + 512 : st.size;
      const mtime = isStale ? Math.floor(st.mtimeMs) - 600_000 : Math.floor(st.mtimeMs);
      insFile.run(rel, size, mtime);
      insNode.run(`node:${rel}`, rel);
    }
    for (const [srcRel, dstRel] of edges) {
      insEdge.run(`node:${srcRel}`, `node:${dstRel}`);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function makeStandardBlueprint({
  projectTitle = '实机验收蓝图',
  nonGoals = ['严禁修改宿主生产配置'],
  maxRepairRounds = 4,
  hardRepairRounds = 6,
  slices = null
} = {}) {
  const defaultSlices = slices || [{
    id: 'S1',
    owner: 'eng',
    tier: 'L1',
    title: '核心验收切片',
    writeScopes: ['src/**'],
    inputs: ['api.txt'],
    requires: [],
    dependsOn: [],
    verifyCmd: 'npm test'
  }];
  return {
    version: 3,
    kind: 'engineering',
    projectTitle,
    reviewScope: 'per_phase',
    goal: '端到端隔离实机验收',
    nonGoals,
    acceptanceVersion: 1,
    acceptanceCriteria: [],
    requirements: [],
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '验收阶段',
      stages: {
        freeze: { contracts: [] },
        build: { waves: [{ id: 'W1', slices: defaultSlices }] },
        review: {
          strategy: 'single',
          finalAuditScope: 'phase_only',
          requireCleanFinalAudit: false,
          maxRepairRounds,
          hardRepairRounds,
          invariants: ['状态机收敛且无漏报']
        },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  };
}

async function runAssertion(id, fn) {
  try {
    const detail = await fn();
    return {
      id,
      status: 'passed',
      detail: sanitizeDetail(detail || '通过')
    };
  } catch (err) {
    return {
      id,
      status: 'failed',
      detail: sanitizeDetail(err?.message || String(err))
    };
  }
}

function assertCond(cond, msg) {
  if (!cond) throw new Error(msg);
}

// =========================================================================
// Case 1: guard-catalog-closed-loop
// =========================================================================
async function runCase1(tempRoot) {
  const assertions = [];

  assertions.push(await runAssertion('catalog_browser_safe_pure_js', () => {
    const catalogAbs = join(REPO_ROOT, 'src', 'core', 'guard-rule-catalog.mjs');
    const catalogBytes = readFileSync(catalogAbs);
    const hasBom = catalogBytes.length >= 3 && catalogBytes[0] === 0xef && catalogBytes[1] === 0xbb && catalogBytes[2] === 0xbf;
    assertCond(!hasBom, 'guard-rule-catalog.mjs 不得包含 UTF-8 BOM');
    const catalogSrc = catalogBytes.toString('utf8');
    assertCond(!/['"]node:[^'"]+['"]/.test(catalogSrc), 'guard-rule-catalog.mjs 存在禁止的 node: 内置依赖');
    assertCond(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(catalogSrc), 'guard-rule-catalog.mjs 存在禁止的 innerHTML 族调用');
    assertCond(!EMOJI_RE.test(catalogSrc), 'guard-rule-catalog.mjs 存在禁止的 emoji');

    const blocking = listBlockingGuardRules();
    assertCond(GUARD_RULE_CATALOG.length >= 25 && blocking.length >= 25, `目录规则数不足: total=${GUARD_RULE_CATALOG.length}, blocking=${blocking.length}`);
    const label3p = getGuardRuleLabel('block_3p_model_switch');
    assertCond(label3p && label3p !== 'block_3p_model_switch', 'block_3p_model_switch 缺少中文标签');

    const appTs = readFileSync(join(REPO_ROOT, 'src', 'ui', 'app.ts'), 'utf8');
    assertCond(/from\s+['"]\.\.\/core\/guard-rule-catalog\.mjs['"]/.test(appTs), 'src/ui/app.ts 未导入 guard-rule-catalog.mjs');
    assertCond(!/\b(?:const|let|var)\s+RULE_LABELS\s*=/.test(appTs), 'src/ui/app.ts 仍存在本地手工 RULE_LABELS 定义');
    return `guard-rule-catalog 纯 JS 校验通过（共 ${GUARD_RULE_CATALOG.length} 条，阻断 ${blocking.length} 条），app.ts 单源导入`;
  }));

  assertions.push(await runAssertion('policy_drift_all_blocking_rules_registered', () => {
    const iso = makeIsolatedEnv(join(tempRoot, 'c1-policy'));
    const res = spawnSync(
      process.execPath,
      [
        '--import', './test/helpers/isolate-tiangong-home.mjs',
        '--test', 'test/policy-drift.test.mjs', 'test/guard-rule-catalog.test.mjs'
      ],
      { cwd: REPO_ROOT, env: iso.env, encoding: 'utf8', windowsHide: true, timeout: 60000 }
    );
    assertCond(res.status === 0, `policy-drift 或 guard-rule-catalog 单测失败 (exit=${res.status}): ${(res.stderr || res.stdout).slice(-200)}`);
    return 'policy-drift.test.mjs 与 guard-rule-catalog.test.mjs 全部绿灯（exit=0）';
  }));

  assertions.push(await runAssertion('hook_dispatch_dist_live_gate', () => {
    assertCond(existsSync(DIST_HOOK_DISPATCH), '缺少编译产物 dist/hook-dispatch.mjs');
    const iso = makeIsolatedEnv(join(tempRoot, 'c1-hook'));
    const payload = {
      hookEventName: 'PreToolUse',
      conversationId: 'acc-hook-live-1',
      lastUserInput: '请把模型切到 Claude',
      toolCall: {
        name: 'swarm',
        args: { action: 'model', name: 'worker-1', model: 'claude-opus-4-6' }
      }
    };
    const res = spawnSync(
      process.execPath,
      [DIST_HOOK_DISPATCH, 'PreToolUse'],
      { input: JSON.stringify(payload), env: iso.env, encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    assertCond(res.status === 0, `dist/hook-dispatch.mjs 异常退出 (exit=${res.status})`);
    const parsed = JSON.parse((res.stdout || '').trim());
    assertCond(parsed?.decision === 'deny', `预期 decision=deny，实际 ${parsed?.decision}`);
    assertCond(getGuardRuleMeta('block_3p_model_switch')?.blocking === true, 'block_3p_model_switch 未登记为 blocking 规则');

    const eventsPath = join(iso.dataDir, 'events.jsonl');
    assertCond(existsSync(eventsPath), '隔离 PLUGIN_DATA 未生成 events.jsonl 审计事件');
    const eventsText = readFileSync(eventsPath, 'utf8');
    assertCond(eventsText.includes('"block_3p_model_switch"') && eventsText.includes('"deny"'), '隔离 events.jsonl 缺少 block_3p_model_switch 阻断事件');
    return 'dist/hook-dispatch.mjs 隔离 PreToolUse 命中 block_3p_model_switch 返回 deny 并落盘隔离审计';
  }));

  return {
    id: 'guard-catalog-closed-loop',
    status: assertions.every((a) => a.status === 'passed') ? 'passed' : 'failed',
    assertions
  };
}

// =========================================================================
// Case 2: stall-circuit-breaker-live
// =========================================================================
async function runCase2(tempRoot) {
  const assertions = [];
  let sharedHandoffFixture = null;

  assertions.push(await runAssertion('review_stall_early_trip', async () => {
    const caseDir = join(tempRoot, 'c2-review-stall');
    const wsRoot = join(caseDir, 'repo');
    const fx = createHostFixture(caseDir, 'acc-stall-rev', wsRoot);
    const bpInputPath = join(caseDir, 'bp-input.json');
    writeFileSync(bpInputPath, JSON.stringify(makeStandardBlueprint({ maxRepairRounds: 4, hardRepairRounds: 6 }), null, 2), 'utf8');

    const initRes = fx.runDistBlueprintCli(['init', '--file', bpInputPath]);
    assertCond(initRes.status === 0 && initRes.json?.ok, `dist init 失败: ${initRes.stderr || initRes.stdout}`);
    await sleep(25);

    fx.writeFileAs('eng', 'src/engine.mjs', 'export const step = 0;\n');
    await sleep(25);
    const inRev1 = fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']);
    assertCond(inRev1.status === 0 && inRev1.json?.ok, `R0 in_review 失败: ${inRev1.stdout}`);
    const bp1 = readBlueprint(join(wsRoot, '.tiangong', 'swarm-blueprint.json'));
    const d1 = bp1.runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    fx.postReviewAs('rev-1', ['src/engine.mjs'], d1, 'FAIL 1/2/0', '发现 1 Critical 与 2 Major 缺陷。');
    await sleep(25);
    const g1 = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复首轮 1/2/0 缺陷']);
    assertCond(g1.status === 0 && g1.json?.ok, `R1 grant-repair 应放行: ${g1.stdout}`);
    await sleep(25);

    fx.writeFileAs('fix-1', 'src/engine.mjs', 'export const step = 1;\n');
    await sleep(25);
    const inRev2 = fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']);
    assertCond(inRev2.status === 0 && inRev2.json?.ok, `R1 in_review 失败: ${inRev2.stdout}`);
    const bp2 = readBlueprint(join(wsRoot, '.tiangong', 'swarm-blueprint.json'));
    const d2 = bp2.runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    fx.postReviewAs('rev-2', ['src/engine.mjs'], d2, 'FAIL 1/2/0', '复核后仍残留 1 Critical 与 2 Major 缺陷。');
    await sleep(25);
    const g2Json = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-2', '--model', ROLES.l1Core, '--reason', '连续不收敛尝试']);
    assertCond(g2Json.status === 4, `预期退码 4，实际 ${g2Json.status}`);
    assertCond(g2Json.json?.code === 'REPAIR_CIRCUIT_BREAKER', `预期 REPAIR_CIRCUIT_BREAKER，实际 ${g2Json.json?.code}`);
    assertCond(g2Json.json?.stall?.reasonCode === 'review_not_converging', `预期 review_not_converging，实际 ${g2Json.json?.stall?.reasonCode}`);
    assertCond(/1\/2\/0 -> 1\/2\/0/.test(g2Json.json?.stall?.trend || ''), `趋势不匹配: ${g2Json.json?.stall?.trend}`);

    const g2Compact = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-2', '--model', ROLES.l1Core, '--reason', '连续不收敛尝试', '--compact']);
    assertCond(g2Compact.status === 4 && g2Compact.stdout.includes('review_not_converging') && g2Compact.stdout.includes('1/2/0 -> 1/2/0'), 'compact 模式未输出停滞原因码与趋势');

    sharedHandoffFixture = fx;
    return 'dist/blueprint-cli 连续 2 轮 FAIL 1/2/0 提前触发 REPAIR_CIRCUIT_BREAKER (exit=4, review_not_converging)';
  }));

  assertions.push(await runAssertion('build_narrow_screen_not_progress', async () => {
    const caseDir = join(tempRoot, 'c2-build-narrow');
    const wsRoot = join(caseDir, 'repo');
    const fx = createHostFixture(caseDir, 'acc-stall-build', wsRoot);
    const bpInputPath = join(caseDir, 'bp-input.json');
    writeFileSync(bpInputPath, JSON.stringify(makeStandardBlueprint({ maxRepairRounds: 4, hardRepairRounds: 6 }), null, 2), 'utf8');

    const initRes = fx.runDistBlueprintCli(['init', '--file', bpInputPath]);
    assertCond(initRes.status === 0 && initRes.json?.ok, `build case init 失败: ${initRes.stdout}`);
    await sleep(25);

    fx.writeFileAs('eng', 'src/calc.mjs', 'export const n = 0;\n');
    await sleep(25);
    const inRev1 = fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']);
    assertCond(inRev1.status === 0, `build R0 in_review 失败: ${inRev1.stdout}`);
    await sleep(25);

    fx.failCmdAs('eng', 'node --test test/all.test.mjs');
    const tFail1 = Date.now();
    recordTestFailureObservation(wsRoot, fx.iso.dataDir, {
      command: 'node --test test/all.test.mjs',
      failedCount: 5,
      totalCount: 20,
      exitCode: 1,
      narrowScreen: false,
      at: tFail1
    }, { now: tFail1 });
    await sleep(25);

    const b1 = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-b1', '--model', ROLES.l1Core, '--repair-kind', 'build', '--reason', '修复首轮 5 项测试失败']);
    assertCond(b1.status === 0 && b1.json?.ok, `build R1 grant-repair 应放行: ${b1.stdout}`);
    await sleep(25);

    fx.writeFileAs('fix-b1', 'src/calc.mjs', 'export const n = 1;\n');
    await sleep(25);
    const inRev2 = fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']);
    assertCond(inRev2.status === 0, `build R1 in_review 失败: ${inRev2.stdout}`);
    await sleep(25);

    fx.failCmdAs('fix-b1', 'node --test --test-name-pattern=smoke test/all.test.mjs');
    const tFail2 = Date.now();
    recordTestFailureObservation(wsRoot, fx.iso.dataDir, {
      command: 'node --test --test-name-pattern=smoke test/all.test.mjs',
      failedCount: 1,
      totalCount: 2,
      exitCode: 1,
      narrowScreen: true,
      at: tFail2
    }, { now: tFail2 });
    await sleep(25);

    const b2 = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-b2', '--model', ROLES.l1Core, '--repair-kind', 'build', '--reason', '窄跑后仅剩 1 项失败']);
    assertCond(b2.status === 4 && b2.json?.code === 'REPAIR_CIRCUIT_BREAKER', `窄跑应触发 REPAIR_CIRCUIT_BREAKER (exit=4)，实际 exit=${b2.status} code=${b2.json?.code}`);
    assertCond(b2.json?.stall?.reasonCode === 'build_not_converging', `预期 build_not_converging，实际 ${b2.json?.stall?.reasonCode}`);
    return '构测窄跑 narrowScreen=true 失败数看似下降仍触发 REPAIR_CIRCUIT_BREAKER (build_not_converging)';
  }));

  assertions.push(await runAssertion('unchanged_snapshot_stall_trip', async () => {
    const caseDir = join(tempRoot, 'c2-unchanged');
    const wsRoot = join(caseDir, 'repo');
    const fx = createHostFixture(caseDir, 'acc-stall-noop', wsRoot);
    const bpInputPath = join(caseDir, 'bp-input.json');
    writeFileSync(bpInputPath, JSON.stringify(makeStandardBlueprint(), null, 2), 'utf8');

    const initRes = fx.runDistBlueprintCli(['init', '--file', bpInputPath]);
    assertCond(initRes.status === 0 && initRes.json?.ok, `unchanged case init 失败: ${initRes.stdout}`);
    await sleep(25);

    fx.writeFileAs('eng', 'src/noop.mjs', 'export const unchanged = 1;\n');
    await sleep(25);
    assertCond(fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']).status === 0, 'R0 in_review 失败');
    await sleep(25);

    const g1 = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-noop', '--model', ROLES.l1Core, '--reason', '首轮空转测试']);
    assertCond(g1.status === 0 && g1.json?.ok, `R1 grant-repair 应放行: ${g1.stdout}`);
    await sleep(25);

    // 零改动直接交回 in_review
    assertCond(fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']).status === 0, '零改动 in_review 失败');
    await sleep(25);

    const g2 = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-noop-2', '--model', ROLES.l1Core, '--reason', '再次空转授修']);
    assertCond(g2.status === 4 && g2.json?.code === 'REPAIR_CIRCUIT_BREAKER', `预期 exit=4 REPAIR_CIRCUIT_BREAKER，实际 exit=${g2.status} code=${g2.json?.code}`);
    assertCond(g2.json?.stall?.reasonCode === 'snapshot_unchanged', `预期 snapshot_unchanged，实际 ${g2.json?.stall?.reasonCode}`);
    return '零有效文件改动交回后触发 snapshot_unchanged 提前软熔断 (exit=4)';
  }));

  assertions.push(await runAssertion('red_to_green_evidence_detected', () => {
    const baseNow = Date.now() - 30_000;
    // 正向：同命令先失败后洁净通过
    const dirPos = join(tempRoot, 'c2-r2g-pos');
    const wsPos = join(dirPos, 'repo');
    const isoPos = makeIsolatedEnv(dirPos);
    initGitWorkspace(wsPos);
    writeFileSync(join(wsPos, 'package.json'), JSON.stringify({ name: 'r2g-demo', scripts: { test: 'node --test' } }) + '\n', 'utf8');
    recordTestFailureObservation(wsPos, isoPos.dataDir, {
      at: baseNow + 1000,
      conversationId: 'c-r2g',
      command: 'node --test test/demo.test.mjs',
      exitCode: 1,
      failedCount: 2,
      totalCount: 6,
      passedCount: 4
    }, { now: baseNow + 1000 });
    const pendingPos = recordPendingTestRun(wsPos, isoPos.dataDir, {
      callId: 'p-pos',
      conversationId: 'c-r2g',
      command: 'node --test test/demo.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    const sealedPos = sealTestReceipt(wsPos, isoPos.dataDir, pendingPos.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 6 条，通过 6，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });
    assertCond(sealedPos.sealed === true, '洁净通过回执封存失败');
    const posRes = detectRedToGreenEvidence(wsPos, isoPos.dataDir, { now: baseNow + 4000 });
    assertCond(posRes.detected === true && posRes.narrowScreen === false && posRes.failedCount === 2, `正向 Red->Green 未命中: ${JSON.stringify(posRes)}`);

    // 反向：full 失败后窄跑通过必须拒判
    const dirNeg = join(tempRoot, 'c2-r2g-neg');
    const wsNeg = join(dirNeg, 'repo');
    const isoNeg = makeIsolatedEnv(dirNeg);
    initGitWorkspace(wsNeg);
    recordTestFailureObservation(wsNeg, isoNeg.dataDir, {
      at: baseNow + 1000,
      conversationId: 'c-narrow',
      command: 'npm test',
      exitCode: 1,
      failedCount: 3,
      totalCount: 12,
      passedCount: 9
    }, { now: baseNow + 1000 });
    const pendingNeg = recordPendingTestRun(wsNeg, isoNeg.dataDir, {
      callId: 'p-neg',
      conversationId: 'c-narrow',
      command: 'node --test --test-name-pattern=smoke test/demo.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    sealTestReceipt(wsNeg, isoNeg.dataDir, pendingNeg.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 2 条，通过 2，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });
    const negRes = detectRedToGreenEvidence(wsNeg, isoNeg.dataDir, { now: baseNow + 4000 });
    assertCond(negRes.detected === false && negRes.narrowScreen === true, `窄跑未拒判: ${JSON.stringify(negRes)}`);

    return 'detectRedToGreenEvidence 正向检出 (failed=2 -> clean pass) 且窄跑严格拒判 (narrowScreen=true)';
  }));

  return {
    caseResult: {
      id: 'stall-circuit-breaker-live',
      status: assertions.every((a) => a.status === 'passed') ? 'passed' : 'failed',
      assertions
    },
    sharedHandoffFixture
  };
}

// =========================================================================
// Case 3: handoff-repair-digest-live
// =========================================================================
async function runCase3(tempRoot, sharedFx) {
  const assertions = [];

  // 若 Case 2 未产出可用夹具，则原地构造一个独立的带返修账本蓝图（捕获初始化异常，防击穿报告落盘）
  let fx = sharedFx;
  let fallbackInitError = null;
  if (!fx) {
    try {
      const caseDir = join(tempRoot, 'c3-fallback-handoff');
      const wsRoot = join(caseDir, 'repo');
      fx = createHostFixture(caseDir, 'acc-handoff', wsRoot);
      const bpInputPath = join(caseDir, 'bp-input.json');
      writeFileSync(bpInputPath, JSON.stringify(makeStandardBlueprint(), null, 2), 'utf8');
      const initRes = fx.runDistBlueprintCli(['init', '--file', bpInputPath]);
      assertCond(initRes.status === 0, 'Case 3 兜底 init 失败');
      await sleep(25);
      fx.writeFileAs('eng', 'src/engine.mjs', 'export const v = 0;\n');
      await sleep(25);
      const inRevRes = fx.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']);
      assertCond(inRevRes.status === 0, 'Case 3 兜底 in_review 失败');
      await sleep(25);
      const bp0 = readBlueprint(join(wsRoot, '.tiangong', 'swarm-blueprint.json'));
      assertCond(Boolean(bp0?.runtime?.sliceEvidence?.S1?.outputDigest), 'Case 3 兜底快照摘要缺失');
      fx.postReviewAs('rev-1', ['src/engine.mjs'], bp0.runtime.sliceEvidence.S1.outputDigest, 'FAIL 1/1/0');
      await sleep(25);
      const repairRes = fx.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复首轮缺陷']);
      assertCond(repairRes.status === 0, 'Case 3 兜底 grant-repair 失败');
    } catch (err) {
      fallbackInitError = err;
      fx = null;
    }
  }

  const bpPath = fx ? join(fx.wsRoot, '.tiangong', 'swarm-blueprint.json') : '';
  const bp = bpPath ? readBlueprint(bpPath) : null;

  assertions.push(await runAssertion('workset_repair_digest_bounded', () => {
    assertCond(!fallbackInitError, `Case 3 兜底夹具初始化失败: ${fallbackInitError?.message || fallbackInitError}`);
    assertCond(Boolean(fx && bp), '无法读取隔离蓝图');
    const baseWorkset = computeBlueprintWorkset(bp, { dataDir: fx.iso.dataDir });
    assertCond(baseWorkset.repairDigest && Array.isArray(baseWorkset.repairDigest.slices), 'workset 缺少 repairDigest');
    assertCond(baseWorkset.repairDigest.slices.length >= 1 && baseWorkset.repairDigest.slices.length <= 6, `repairDigest 切片数越界: ${baseWorkset.repairDigest.slices.length}`);
    assertCond(baseWorkset.repairDigest.causationNotice === REPAIR_CAUSATION_NOTICE, 'causationNotice 与契约常量不一致');

    // 构造多切片超限私密审计覆盖，验证有界裁剪（<=6 切片、每片 <=3 条）且纯返修历史不改 worksetHash
    const manyAudits = {};
    for (let i = 1; i <= 9; i += 1) {
      manyAudits[`S-extra-${i}`] = Array.from({ length: 5 }, (_, j) => ({
        attemptId: `att-${i}-${j}`,
        repairKind: 'review',
        repairStage: 'slice',
        verdict: { critical: 0, major: 1, minor: 0, countsKnown: true },
        handoverReason: `原因 ${i}-${j}`,
        at: Date.now() - (10 - j) * 1000
      }));
    }
    const boundedWorkset = computeBlueprintWorkset(bp, { dataDir: fx.iso.dataDir, privateAuditsBySlice: manyAudits });
    assertCond(boundedWorkset.repairDigest.slices.length <= 6, `超限切片未裁剪: ${boundedWorkset.repairDigest.slices.length}`);
    assertCond(boundedWorkset.repairDigest.slices.every((s) => s.entries.length <= 3), '单切片条目未裁剪至 <=3');
    assertCond(boundedWorkset.repairDigest.truncatedCount > 0, 'truncatedCount 应大于 0');
    assertCond(boundedWorkset.worksetHash === baseWorkset.worksetHash, '纯返修记录变化不应改变 worksetHash');
    return 'computeBlueprintWorkset 输出有界 repairDigest（<=6 片、<=3 条）且 worksetHash 保持不变';
  }));

  assertions.push(await runAssertion('fresh_prompt_stable_first_order', () => {
    assertCond(!fallbackInitError, `Case 3 兜底夹具初始化失败: ${fallbackInitError?.message || fallbackInitError}`);
    assertCond(Boolean(fx && bp), '无法读取隔离蓝图');
    const prompt = buildFreshSessionPrompt(bp, { dataDir: fx.iso.dataDir });
    const idxReq = prompt.indexOf('【执行要求】');
    const idxWorkset = prompt.indexOf('【必读与客观工作集】');
    const idxDigest = prompt.indexOf('【返修排障摘要】');
    const idxNotice = prompt.indexOf(REPAIR_CAUSATION_NOTICE);
    const idxNonGoals = prompt.indexOf('禁止越界');
    assertCond(idxReq >= 0 && idxWorkset > idxReq, '固定执行要求须位于动态工作集之前');
    assertCond(idxNonGoals >= 0 && idxNonGoals < idxWorkset, '固定禁止越界锚点须前置');
    assertCond(idxDigest > idxWorkset, '【返修排障摘要】须位于动态工作集之后');
    assertCond(idxNotice > idxDigest, 'REPAIR_CAUSATION_NOTICE 须位于返修排障摘要末尾');
    return 'buildFreshSessionPrompt 严格遵守 stable-first 顺序（固定锚点 -> 动态工作集 -> 返修排障摘要 -> 因果声明）';
  }));

  assertions.push(await runAssertion('execution_board_and_status_consistent', () => {
    assertCond(!fallbackInitError, `Case 3 兜底夹具初始化失败: ${fallbackInitError?.message || fallbackInitError}`);
    assertCond(Boolean(fx && bp), '无法读取隔离蓝图');
    const renderRes = fx.runDistBlueprintCli(['render-board']);
    assertCond(renderRes.status === 0, `render-board 失败: ${renderRes.stdout}`);
    const boardText = readFileSync(join(fx.wsRoot, '.tiangong', 'execution-board.md'), 'utf8');

    const statusRes = fx.runDistBlueprintCli(['status', '--compact']);
    assertCond(statusRes.status === 0, `status --compact 失败: ${statusRes.stdout}`);
    const statusText = statusRes.stdout;

    const promptText = buildFreshSessionPrompt(bp, { dataDir: fx.iso.dataDir });

    for (const [label, text] of [['execution-board.md', boardText], ['status --compact', statusText], ['buildFreshSessionPrompt', promptText]]) {
      assertCond(text.includes('【返修排障摘要】'), `${label} 缺少【返修排障摘要】`);
      assertCond(text.includes('- S1 ['), `${label} 缺少 S1 排障行`);
      assertCond(text.includes(REPAIR_CAUSATION_NOTICE), `${label} 缺少因果声明`);
    }
    return 'dist status --compact、execution-board.md 与 buildFreshSessionPrompt 排障摘要三端单源一致';
  }));

  return {
    id: 'handoff-repair-digest-live',
    status: assertions.every((a) => a.status === 'passed') ? 'passed' : 'failed',
    assertions
  };
}

// =========================================================================
// Case 4: codegraph-dependency-injection-live
// =========================================================================
async function runCase4(tempRoot) {
  const assertions = [];

  assertions.push(await runAssertion('codegraph_catches_non_regex_hub', () => {
    const wsRoot = join(tempRoot, 'c4-hub');
    mkdirSync(join(wsRoot, 'src', 'core'), { recursive: true });
    mkdirSync(join(wsRoot, 'src', 'modB'), { recursive: true });
    writeFileSync(join(wsRoot, 'src', 'core', 'order-math.mjs'), 'export const calc = (x) => x * 2;\n', 'utf8');
    writeFileSync(join(wsRoot, 'src', 'modB', 'ReportService.mjs'), 'import { calc } from "../core/order-math.mjs";\nexport const run = () => calc(3);\n', 'utf8');
    buildCodegraphDb(
      wsRoot,
      ['src/core/order-math.mjs', 'src/modB/ReportService.mjs'],
      [['src/modB/ReportService.mjs', 'src/core/order-math.mjs']]
    );

    const shards = [{ id: 'shard-report', files: ['src/modB/ReportService.mjs'] }];
    const withoutCg = analyzeShardCoupling(shards, ['src/core/order-math.mjs'], {
      workspaceRoot: wsRoot,
      depGraph: null,
      onlyRegexHighFanout: true
    });
    assertCond(!withoutCg.coupledIds.has('shard-report'), '普通文件名在纯正则下不应被命中');

    const depGraph = queryCodegraphDependencies(wsRoot, ['src/core/order-math.mjs', 'src/modB/ReportService.mjs'], { maxHops: 2 });
    assertCond(depGraph.available === true, 'CodeGraph 依赖图查询不可用');
    const withCg = analyzeShardCoupling(shards, ['src/core/order-math.mjs'], {
      workspaceRoot: wsRoot,
      depGraph,
      onlyRegexHighFanout: true
    });
    assertCond(withCg.coupledIds.has('shard-report'), '注入 depGraph 后必须捕获非正则普通文件名反向依赖');
    assertCond(withCg.couplingSource === 'codegraph', `预期 couplingSource=codegraph，实际 ${withCg.couplingSource}`);
    assertCond(withCg.codegraphImpactedFiles.includes('src/modB/ReportService.mjs'), 'codegraphImpactedFiles 缺少波及文件');
    return 'CodeGraph 依赖注入补齐普通文件名 order-math.mjs -> ReportService.mjs 漏报';
  }));

  assertions.push(await runAssertion('codegraph_avoids_false_positive_invalidation', () => {
    const wsRoot = join(tempRoot, 'c4-fp');
    mkdirSync(join(wsRoot, 'src', 'core'), { recursive: true });
    mkdirSync(join(wsRoot, 'src', 'modB'), { recursive: true });
    writeFileSync(join(wsRoot, 'src', 'core', 'utils.mjs'), 'export const fmt = (s) => String(s);\n', 'utf8');
    // 注释提及 utils 诱导正则误报，但 CodeGraph 中无任何边指向 src/core/utils.mjs
    writeFileSync(join(wsRoot, 'src', 'modB', 'ReportService.mjs'), '// unrelated comment mentioning utils only\nexport const report = () => 1;\n', 'utf8');
    buildCodegraphDb(wsRoot, ['src/core/utils.mjs', 'src/modB/ReportService.mjs'], []);

    const shards = [{ id: 'shard-report', files: ['src/modB/ReportService.mjs'] }];
    const withoutCg = analyzeShardCoupling(shards, ['src/core/utils.mjs'], {
      workspaceRoot: wsRoot,
      depGraph: null,
      onlyRegexHighFanout: true
    });
    assertCond(withoutCg.coupledIds.has('shard-report'), '对照组正则回退应命中 utils 词法误报');

    const depGraph = queryCodegraphDependencies(wsRoot, ['src/core/utils.mjs', 'src/modB/ReportService.mjs'], { maxHops: 2 });
    assertCond(depGraph.available === true && depGraph.staleFiles.length === 0, '测试文件应全量 fresh');
    const withCg = analyzeShardCoupling(shards, ['src/core/utils.mjs'], {
      workspaceRoot: wsRoot,
      depGraph,
      onlyRegexHighFanout: true
    });
    assertCond(!withCg.coupledIds.has('shard-report'), '全量 fresh 且零反向依赖的分片不得被误废');
    assertCond(withCg.couplingSource === 'codegraph', `预期 couplingSource=codegraph，实际 ${withCg.couplingSource}`);
    assertCond(withCg.codegraphExemptedFiles.includes('src/core/utils.mjs'), '缺少豁免诊断记录');
    return '全量 fresh 且零反向依赖时消除 utils.mjs 正则误废，保留分片复用';
  }));

  assertions.push(await runAssertion('stale_index_falls_back_to_regex', () => {
    const wsRoot = join(tempRoot, 'c4-stale');
    mkdirSync(join(wsRoot, 'src', 'core'), { recursive: true });
    mkdirSync(join(wsRoot, 'src', 'modB'), { recursive: true });
    writeFileSync(join(wsRoot, 'src', 'core', 'utils.mjs'), 'export const fmt = (s) => String(s);\n', 'utf8');
    writeFileSync(join(wsRoot, 'src', 'modB', 'ReportService.mjs'), '// uses utils\nexport const report = () => 1;\n', 'utf8');
    buildCodegraphDb(
      wsRoot,
      ['src/core/utils.mjs', 'src/modB/ReportService.mjs'],
      [],
      { staleFiles: new Set(['src/core/utils.mjs']) }
    );

    const depGraph = queryCodegraphDependencies(wsRoot, ['src/core/utils.mjs', 'src/modB/ReportService.mjs'], { maxHops: 2 });
    assertCond(depGraph.available === true && depGraph.staleFiles.includes('src/core/utils.mjs'), '陈旧文件应落入 staleFiles');
    const analysis = analyzeShardCoupling(
      [{ id: 'shard-report', files: ['src/modB/ReportService.mjs'] }],
      ['src/core/utils.mjs'],
      { workspaceRoot: wsRoot, depGraph, onlyRegexHighFanout: true }
    );
    assertCond(analysis.couplingSource === 'regex_fallback', `陈旧索引必须回退 regex_fallback，实际 ${analysis.couplingSource}`);
    assertCond(analysis.coupledIds.has('shard-report'), '陈旧索引回退正则后不得漏报');
    return '陈旧索引（mtime/size 失配）自动回退 regex_fallback 并保守联动，零漏报';
  }));

  assertions.push(await runAssertion('blueprint_cli_dist_live_with_codegraph', async () => {
    // 子项 A：dist/blueprint-cli init + validate 跨切片隐式耦合预警（非阻断）
    const dirA = join(tempRoot, 'c4-cli-init');
    const wsA = join(dirA, 'repo');
    const fxA = createHostFixture(dirA, 'acc-cg-init', wsA);
    mkdirSync(join(wsA, 'src', 'core'), { recursive: true });
    mkdirSync(join(wsA, 'src', 'ui'), { recursive: true });
    writeFileSync(join(wsA, 'src', 'core', 'order-math.mjs'), 'export const calc = (n) => n + 1;\n', 'utf8');
    writeFileSync(join(wsA, 'src', 'ui', 'panel.mjs'), 'import { calc } from "../core/order-math.mjs";\nexport const render = () => calc(1);\n', 'utf8');
    gitRun(wsA, 'add', '-A');
    gitRun(wsA, 'commit', '-m', 'add core and ui');
    buildCodegraphDb(
      wsA,
      ['src/core/order-math.mjs', 'src/ui/panel.mjs'],
      [['src/ui/panel.mjs', 'src/core/order-math.mjs']]
    );

    const twoSliceBp = makeStandardBlueprint({
      slices: [
        {
          id: 'S-core',
          owner: 'eng-core',
          tier: 'L1',
          title: '核心数学',
          writeScopes: ['src/core/**'],
          inputs: ['api.txt'],
          requires: [],
          dependsOn: [],
          verifyCmd: 'npm test'
        },
        {
          id: 'S-ui',
          owner: 'eng-ui',
          tier: 'L2',
          title: '界面面板',
          writeScopes: ['src/ui/**'],
          inputs: ['api.txt'],
          requires: [],
          dependsOn: [],
          verifyCmd: 'npm test'
        }
      ]
    });
    const bpPathA = join(dirA, 'bp-two.json');
    writeFileSync(bpPathA, JSON.stringify(twoSliceBp, null, 2), 'utf8');

    const valRes = fxA.runDistBlueprintCli(['validate', '--file', bpPathA]);
    assertCond(valRes.status === 0 && valRes.json?.ok === true, `validate 应非阻断通过 (exit=0)，实际 exit=${valRes.status}`);
    assertCond(
      Array.isArray(valRes.json?.implicitCouplingWarnings) &&
      valRes.json.implicitCouplingWarnings.some((w) => w.fromSliceId === 'S-ui' && w.toSliceId === 'S-core'),
      `validate 缺少 S-ui -> S-core 隐式耦合预警: ${valRes.stdout}`
    );

    const initRes = fxA.runDistBlueprintCli(['init', '--file', bpPathA]);
    assertCond(initRes.status === 0 && initRes.json?.ok === true, `init 应非阻断通过 (exit=0)，实际 exit=${initRes.status}`);
    assertCond(
      Array.isArray(initRes.json?.warnings) && initRes.json.warnings.some((w) => String(w).includes('CodeGraph')),
      'init 输出 warnings 缺少 CodeGraph 隐式耦合预警'
    );

    // 子项 B：dist/blueprint-cli check-acceptance --slice 实机 CodeGraph 依赖注入补齐漏报
    const dirB = join(tempRoot, 'c4-cli-check');
    const wsB = join(dirB, 'repo');
    const fxB = createHostFixture(dirB, 'acc-cg-check', wsB);
    const bpPathB = join(dirB, 'bp-one.json');
    writeFileSync(bpPathB, JSON.stringify(makeStandardBlueprint(), null, 2), 'utf8');
    assertCond(fxB.runDistBlueprintCli(['init', '--file', bpPathB]).status === 0, 'check-acceptance 用例 init 失败');
    await sleep(25);

    fxB.writeFileAs('eng', 'src/core/order-math.mjs', 'export const calc = (x) => x + 1;\n');
    fxB.writeFileAs('eng', 'src/modB/ReportService.mjs', 'import { calc } from "../core/order-math.mjs";\nexport const run = () => calc(2);\n');
    fxB.writeFileAs('eng', 'src/modC/Independent.mjs', 'export const indep = () => 42;\n');
    buildCodegraphDb(
      wsB,
      ['src/core/order-math.mjs', 'src/modB/ReportService.mjs', 'src/modC/Independent.mjs'],
      [['src/modB/ReportService.mjs', 'src/core/order-math.mjs']]
    );
    await sleep(25);
    assertCond(fxB.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']).status === 0, 'R0 in_review 失败');
    const bpB1 = readBlueprint(join(wsB, '.tiangong', 'swarm-blueprint.json'));
    const dB1 = bpB1.runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    fxB.postReviewAs('rev-pass', ['src/modB/ReportService.mjs', 'src/modC/Independent.mjs'], dB1, 'PASS 0/0/0');
    fxB.postReviewAs('rev-fail', ['src/core/order-math.mjs'], dB1, 'FAIL 0/1/0');
    await sleep(25);
    assertCond(
      fxB.runDistBlueprintCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复 order-math']).status === 0,
      'grant-repair 失败'
    );
    await sleep(25);

    fxB.writeFileAs('fix-1', 'src/core/order-math.mjs', 'export const calc = (x) => x + 2;\n');
    buildCodegraphDb(
      wsB,
      ['src/core/order-math.mjs', 'src/modB/ReportService.mjs', 'src/modC/Independent.mjs'],
      [['src/modB/ReportService.mjs', 'src/core/order-math.mjs']]
    );
    await sleep(25);
    assertCond(fxB.runDistBlueprintCli(['advance', '--slice', 'S1', '--status', 'in_review']).status === 0, 'R1 in_review 失败');
    await sleep(25);

    const checkRes = fxB.runDistBlueprintCli(['check-acceptance', '--slice', 'S1']);
    assertCond(checkRes.json?.couplingSource === 'codegraph', `dist check-acceptance 预期 couplingSource=codegraph，实际 ${checkRes.json?.couplingSource}`);
    assertCond(
      Array.isArray(checkRes.json?.codegraphImpactedFiles) && checkRes.json.codegraphImpactedFiles.includes('src/modB/ReportService.mjs'),
      `codegraphImpactedFiles 未捕获 ReportService.mjs: ${JSON.stringify(checkRes.json?.codegraphImpactedFiles)}`
    );
    assertCond(
      Array.isArray(checkRes.json?.review?.required) && checkRes.json.review.required.includes('src/modB/ReportService.mjs'),
      'review.required 未将受波及的 ReportService.mjs 拉回必审清单'
    );
    assertCond(
      Array.isArray(checkRes.json?.review?.reusable) && checkRes.json.review.reusable.includes('src/modC/Independent.mjs'),
      '无关分片 Independent.mjs 应保持可复用'
    );
    return 'dist/blueprint-cli init/validate 输出跨切片隐式耦合预警，check-acceptance 实机注入 CodeGraph 捕获波及文件';
  }));

  return {
    id: 'codegraph-dependency-injection-live',
    status: assertions.every((a) => a.status === 'passed') ? 'passed' : 'failed',
    assertions
  };
}

// =========================================================================
// Case 5: ab-eval-and-release-safety
// =========================================================================
async function runCase5(tempRoot) {
  const assertions = [];
  const baseCond = {
    repoCommit: 'b898f6d',
    taskSetHash: 'fusion-acc-v1',
    model: 'gemini-4-neon-high',
    effort: 'high',
    rulesHash: 'rules-v1',
    promptTemplateHash: 'tpl-v1',
    workspaceMode: 'inherit'
  };

  assertions.push(await runAssertion('ab_eval_uses_real_pricing_and_ci', () => {
    const dir = join(tempRoot, 'c5-pricing');
    const iso = makeIsolatedEnv(dir);
    const samples = [
      { id: 'a1', taskId: 't1', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 60000, cachedInput: 0, output: 2000 }, readCount: 4, toolCalls: 5, durationMs: 18000, turns: 4, passed: true },
      { id: 'a2', taskId: 't2', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 58000, cachedInput: 0, output: 2100 }, readCount: 3, toolCalls: 5, durationMs: 17500, turns: 4, passed: true },
      { id: 'a3', taskId: 't3', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 62000, cachedInput: 0, output: 1900 }, readCount: 4, toolCalls: 4, durationMs: 19000, turns: 4, passed: true },
      { id: 'b1', taskId: 't1', arm: 'B', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 5000, cachedInput: 55000, output: 2000 }, readCount: 4, toolCalls: 5, durationMs: 11000, turns: 3, passed: true },
      { id: 'b2', taskId: 't2', arm: 'B', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 5500, cachedInput: 52500, output: 2100 }, readCount: 3, toolCalls: 5, durationMs: 11500, turns: 3, passed: true },
      { id: 'b3', taskId: 't3', arm: 'B', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 4800, cachedInput: 57200, output: 1900 }, readCount: 4, toolCalls: 4, durationMs: 12000, turns: 3, passed: true }
    ];
    const sampleFile = join(dir, 'samples.json');
    writeFileSync(sampleFile, JSON.stringify({ samples }, null, 2), 'utf8');

    const res = spawnSync(
      process.execPath,
      [EVAL_AB_SCRIPT, '--input', sampleFile, '--data-dir', iso.dataDir, '--seed', '42', '--iterations', '500', '--json'],
      { env: iso.env, encoding: 'utf8', windowsHide: true, timeout: 20000 }
    );
    assertCond(res.status === 0, `eval-ab-effort 失败 (exit=${res.status}): ${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assertCond(report.valid === true, '评测报告应为 valid=true');
    const cost = report.metrics?.costUsd;
    assertCond(cost && !cost.insufficient, '缺少有效 costUsd 指标');
    assertCond(
      Number.isFinite(cost.meanA) && Number.isFinite(cost.meanB) &&
      Number.isFinite(cost.delta) && Number.isFinite(cost.ci95?.low) && Number.isFinite(cost.ci95?.high),
      'costUsd 统计指标存在 NaN 或非有限数'
    );
    assertCond(cost.meanA > cost.meanB && cost.delta < 0, `缓存命中组成本应显著低于非缓存组: A=${cost.meanA}, B=${cost.meanB}`);
    return `eval-ab-effort 真实费率与 95% CI 生效（缓存组成本 ${cost.meanB} < 非缓存组 ${cost.meanA}）`;
  }));

  assertions.push(await runAssertion('ab_eval_rejects_zero_read_and_drift', () => {
    const dir = join(tempRoot, 'c5-reject');
    const iso = makeIsolatedEnv(dir);

    // 1) 零读取跑飞样本显式出现在 excludedSamples
    const zeroReadSamples = [
      { id: 'a1', taskId: 't1', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 10000, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 10000, turns: 2, passed: true },
      { id: 'a2', taskId: 't2', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 11000, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 10500, turns: 2, passed: true },
      { id: 'b1', taskId: 't1', arm: 'B', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 9000, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 9000, turns: 2, passed: true },
      { id: 'b2', taskId: 't2', arm: 'B', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 9500, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 9500, turns: 2, passed: true },
      { id: 'b-runaway', taskId: 't3', arm: 'B', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 2000, cachedInput: 0, output: 300 }, readCount: 0, toolCalls: 0, durationMs: 800, turns: 1, passed: false }
    ];
    const zeroFile = join(dir, 'zero-read.json');
    writeFileSync(zeroFile, JSON.stringify({ samples: zeroReadSamples }, null, 2), 'utf8');
    const resZero = spawnSync(
      process.execPath,
      [EVAL_AB_SCRIPT, '--input', zeroFile, '--data-dir', iso.dataDir, '--seed', '42', '--iterations', '200', '--json'],
      { env: iso.env, encoding: 'utf8', windowsHide: true, timeout: 20000 }
    );
    assertCond(resZero.status === 0, `零读取过滤场景应正常输出报告 (exit=${resZero.status})`);
    const repZero = JSON.parse(resZero.stdout);
    assertCond(
      Array.isArray(repZero.excludedSamples) &&
      repZero.excludedSamples.some((x) => x.id === 'b-runaway' && x.reason === 'zero_read_runaway'),
      `零读取样本未显式列入 excludedSamples: ${JSON.stringify(repZero.excludedSamples)}`
    );

    // 2) 跨组条件漂移返回退出码 2 与 CONDITION_DRIFT
    const driftCondB = { ...baseCond, effort: 'medium' };
    const driftSamples = [
      { id: 'da1', taskId: 't1', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 10000, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 10000, turns: 2, passed: true },
      { id: 'da2', taskId: 't2', arm: 'A', model: 'gemini-4-neon-high', condition: baseCond, tokens: { input: 10500, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 10200, turns: 2, passed: true },
      { id: 'db1', taskId: 't1', arm: 'B', model: 'gemini-4-neon-high', condition: driftCondB, tokens: { input: 9000, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 9000, turns: 2, passed: true },
      { id: 'db2', taskId: 't2', arm: 'B', model: 'gemini-4-neon-high', condition: driftCondB, tokens: { input: 9200, cachedInput: 20000, output: 1000 }, readCount: 2, toolCalls: 3, durationMs: 9200, turns: 2, passed: true }
    ];
    const driftFile = join(dir, 'drift.json');
    writeFileSync(driftFile, JSON.stringify({ samples: driftSamples }, null, 2), 'utf8');
    const resDrift = spawnSync(
      process.execPath,
      [EVAL_AB_SCRIPT, '--input', driftFile, '--data-dir', iso.dataDir, '--json'],
      { env: iso.env, encoding: 'utf8', windowsHide: true, timeout: 20000 }
    );
    assertCond(resDrift.status === 2, `条件漂移预期退出码 2，实际 ${resDrift.status}`);
    const repDrift = JSON.parse(resDrift.stdout);
    assertCond(repDrift.rejectionReason === 'CONDITION_DRIFT' && repDrift.valid === false, `条件漂移拒绝字段异常: ${JSON.stringify(repDrift.rejectionReason)}`);
    return '零读取样本显式剔除 (zero_read_runaway)，条件漂移返回 exit=2 与 CONDITION_DRIFT';
  }));

  assertions.push(await runAssertion('sidebar_bundle_built_and_safe', () => {
    assertCond(existsSync(DIST_SIDEBAR_PANEL), '缺少编译产物 dist/sidebar-panel.js');
    assertCond(existsSync(DIST_SIDECAR), '缺少编译产物 dist/sidecar.mjs');
    assertCond(existsSync(DIST_HOOK_DISPATCH), '缺少编译产物 dist/hook-dispatch.mjs');

    const sidebarCode = readFileSync(DIST_SIDEBAR_PANEL, 'utf8');
    assertCond(sidebarCode.length > 1000, 'dist/sidebar-panel.js 体积异常偏小');
    assertCond(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(sidebarCode), 'dist/sidebar-panel.js 包含禁止的 innerHTML 族调用');
    assertCond(!EMOJI_RE.test(sidebarCode) && !EMOJI_RE.test(decodeJsUnicodeEscapes(sidebarCode)), 'dist/sidebar-panel.js 包含禁止的 emoji');

    for (const ruleId of ['block_3p_model_switch', 'safety_fence_fs', 'stop_require_daily_review']) {
      const label = getGuardRuleLabel(ruleId);
      assertCond(label && sidebarCode.includes(label), `dist/sidebar-panel.js 未内联单源规则标签 ${ruleId}`);
    }

    const sidecarStat = statSync(DIST_SIDECAR);
    assertCond(sidecarStat.size > 10000, 'dist/sidecar.mjs 体积异常偏小');

    const hookCode = readFileSync(DIST_HOOK_DISPATCH, 'utf8');
    assertCond(!hookCode.includes('codegraph-query'), 'dist/hook-dispatch.mjs 违规包含 codegraph-query');
    return 'dist/sidebar-panel.js、dist/sidecar.mjs 与 dist/hook-dispatch.mjs 产物齐备，单源标签与安全红线全过';
  }));

  return {
    id: 'ab-eval-and-release-safety',
    status: assertions.every((a) => a.status === 'passed') ? 'passed' : 'failed',
    assertions
  };
}

async function main() {
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(join(tmpdir(), 'tg-fusion-acc-'));
  let cases = [];
  try {
    const case1 = await runCase1(tempRoot);
    const { caseResult: case2, sharedHandoffFixture } = await runCase2(tempRoot);
    const case3 = await runCase3(tempRoot, sharedHandoffFixture);
    const case4 = await runCase4(tempRoot);
    const case5 = await runCase5(tempRoot);
    cases = [case1, case2, case3, case4, case5];
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }

  const totalCases = cases.length;
  const passedCases = cases.filter((c) => c.status === 'passed').length;
  const allAssertions = cases.flatMap((c) => c.assertions);
  const totalAssertions = allAssertions.length;
  const passedAssertions = allAssertions.filter((a) => a.status === 'passed').length;
  const allPassed = passedCases === totalCases && passedAssertions === totalAssertions;

  const completedAt = Math.max(startedAt, Date.now());
  const report = {
    version: 1,
    scope: 'local',
    kind: 'test',
    environment: 'isolated',
    startedAt,
    completedAt,
    summary: sanitizeDetail(
      `天工融合五大治理机制隔离实机验收：用例 ${passedCases}/${totalCases} 通过，断言 ${passedAssertions}/${totalAssertions} 通过。`,
      512
    ),
    cases
  };

  mkdirSync(dirname(REPORT_ABS_PATH), { recursive: true });
  const rawBytes = Buffer.from(JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(REPORT_ABS_PATH, rawBytes);
  const digest = createHash('sha256').update(rawBytes).digest('hex');

  for (const c of cases) {
    const cPassed = c.assertions.filter((a) => a.status === 'passed').length;
    process.stdout.write(`[${c.status.toUpperCase()}] ${c.id} (${cPassed}/${c.assertions.length})\n`);
    for (const a of c.assertions) {
      if (a.status !== 'passed') {
        process.stdout.write(`  - FAILED ${a.id}: ${a.detail}\n`);
      }
    }
  }
  process.stdout.write(`报告已落盘：${REPORT_REL_PATH}（用例 ${passedCases}/${totalCases}，断言 ${passedAssertions}/${totalAssertions}）\n`);
  process.stdout.write(`TG-ACCEPTANCE-V1 ${digest}\n`);

  process.exitCode = allPassed ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(`验收脚本运行异常：${sanitizeDetail(err?.message || String(err))}\n`);
  process.exitCode = 1;
});
