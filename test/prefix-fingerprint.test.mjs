import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_PREFIX_FILE_BYTES,
  classifyCacheDrop,
  discoverLocalToolSources,
  estimateLocalPrefixBreakdown,
  findHistoricalPrefixBreakdown,
  findPrefixChangeBetween,
  getPrefixFingerprintPath,
  scanPrefixFingerprintsOnce
} from '../src/core/prefix-fingerprint.mjs';
import { scanCacheTelemetryOnce } from '../src/core/cache-monitor.mjs';
import { readEvents } from '../src/core/events.mjs';
import { CACHE_DROP_LABELS } from '../src/core/insights-contract.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createFingerprintEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-prefix-fp-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'antigravity');
  const configRoot = join(root, 'config');
  const wsA = join(root, 'workspaces', 'proj-a');
  const wsB = join(root, 'workspaces', 'proj-b');

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(configRoot, { recursive: true });
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });

  return {
    root,
    dataDir,
    appDataDir,
    configRoot,
    wsA,
    wsB,
    writeFile(targetPath, content) {
      mkdirSync(join(targetPath, '..'), { recursive: true });
      writeFileSync(targetPath, content, 'utf8');
    },
    writeConvDb(convId, rows) {
      const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
      const db = new DatabaseSync(dbPath);
      db.exec(
        'CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); ' +
        'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);'
      );
      for (const r of rows) {
        db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?, ?)').run(
          r.idx,
          buildGenMetadataBlob({
            modelName: r.modelName,
            inputTokens: r.inputTokens,
            cacheReadTokens: r.cacheReadTokens,
            outputTokens: r.outputTokens ?? 200,
            stepIndex: r.stepIndex
          })
        );
        if (r.stepIndex !== undefined && r.ts !== undefined) {
          db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?)').run(
            r.stepIndex,
            buildStepMetadataBlob(r.ts)
          );
        }
      }
      db.close();
    },
    writeTranscript(convId, lines) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
      writeFileSync(join(dir, 'transcript.jsonl'), content, 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('prefix-fingerprint: 扫描本机三类源、插件启停过滤、SKILL frontmatter 摘要、512KB 上限与脱敏路径', () => {
  const env = createFingerprintEnv();
  try {
    // 1. 全局规则、config.json 与全局 mcp_config.json / skills
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 全局规则\n禁止硬编码密钥。');
    env.writeFile(join(env.configRoot, 'mcp_config.json'), JSON.stringify({ mcpServers: { fs: { command: 'node' } } }));
    env.writeFile(
      join(env.configRoot, 'config.json'),
      JSON.stringify({
        plugins: {
          'enabled-plug': { enabled: true },
          'disabled-plug': { enabled: false }
        }
      })
    );
    const largeSkillBody = '正文说明：' + 'A'.repeat(6000);
    env.writeFile(
      join(env.configRoot, 'skills', 'alpha', 'SKILL.md'),
      `---\nname: alpha\ndescription: >-\n  测试多行折叠\n  技能描述\n---\n\n${largeSkillBody}\n`
    );

    // 2. 已启用插件 vs 已禁用插件 vs 默认 disabled 插件
    env.writeFile(join(env.configRoot, 'plugins', 'enabled-plug', 'plugin.json'), '{"name":"enabled-plug"}');
    env.writeFile(join(env.configRoot, 'plugins', 'enabled-plug', 'rules', 'AGENTS.md'), '# 启用插件规则');
    env.writeFile(
      join(env.configRoot, 'plugins', 'enabled-plug', 'skills', 'p-skill', 'SKILL.md'),
      '---\nname: p-skill\ndescription: enabled plugin skill\n---\n\n# body\n'
    );
    env.writeFile(join(env.configRoot, 'plugins', 'enabled-plug', 'mcp_config.json'), '{"mcpServers":{}}');

    env.writeFile(join(env.configRoot, 'plugins', 'disabled-plug', 'plugin.json'), '{"name":"disabled-plug"}');
    env.writeFile(join(env.configRoot, 'plugins', 'disabled-plug', 'rules', 'AGENTS.md'), '# 禁用插件规则不应计入');
    env.writeFile(
      join(env.configRoot, 'plugins', 'disabled-plug', 'skills', 'd-skill', 'SKILL.md'),
      '---\nname: d-skill\ndescription: should be excluded\n---\n'
    );
    env.writeFile(join(env.configRoot, 'plugins', 'disabled-plug', 'mcp_config.json'), '{"mcpServers":{"x":{}}}');

    env.writeFile(
      join(env.configRoot, 'plugins', 'shipped-off', 'plugin.json'),
      '{"name":"shipped-off","disabled":true}'
    );
    env.writeFile(join(env.configRoot, 'plugins', 'shipped-off', 'rules', 'AGENTS.md'), '# 默认关闭插件规则');

    // 3. 工作区规则（含超 512KB 截断测试）
    env.writeFile(join(env.wsA, 'AGENTS.md'), '# 项目 A 规则');
    env.writeFile(join(env.wsA, 'GEMINI.md'), '# Gemini 项目指令');
    env.writeFile(join(env.wsA, '.agents', 'rules', 'style.md'), '# 代码风格');
    env.writeFile(join(env.wsA, 'rules', 'huge.md'), 'X'.repeat(MAX_PREFIX_FILE_BYTES + 4096));

    // 可选符号链接跳过校验（Windows 非提权环境可能 EPERM）
    const linkTarget = join(env.root, 'outside.md');
    env.writeFile(linkTarget, '# 外部越界文件');
    const linkRulePath = join(env.wsA, '.agents', 'rules', 'symlink-skip.md');
    let symlinkCreated = false;
    try {
      symlinkSync(linkTarget, linkRulePath, 'file');
      symlinkCreated = true;
    } catch {
      // 无符号链接权限时跳过
    }

    // 仅传 appDataDir + workspaceRoot：应自动推断 sibling configRoot 且绝不扫描宿主机 ~/.gemini / ~/.agents
    const breakdown = estimateLocalPrefixBreakdown({
      appDataDir: env.appDataDir,
      workspaceRoot: env.wsA
    });

    assert.equal(breakdown.byKind.rule.count, 6); // global AGENTS + enabled-plug AGENTS + wsA (AGENTS/GEMINI/.agents/rules/rules)
    assert.equal(breakdown.byKind.skill.count, 2); // alpha + p-skill（disabled-plug 不计入）
    assert.equal(breakdown.byKind.plugin.count, 4); // config.json + 3 个 plugin.json
    assert.equal(breakdown.byKind.mcp.count, 2); // global mcp + enabled-plug mcp

    const displayPaths = breakdown.files.map((f) => f.displayPath);
    assert.ok(displayPaths.includes('~/.gemini/config/AGENTS.md'));
    assert.ok(displayPaths.includes('~/.gemini/config/plugins/enabled-plug/rules/AGENTS.md'));
    assert.ok(!displayPaths.some((p) => p.includes('disabled-plug/rules')));
    assert.ok(!displayPaths.some((p) => p.includes('disabled-plug/skills')));
    assert.ok(!displayPaths.some((p) => p.includes('disabled-plug/mcp_config')));
    assert.ok(!displayPaths.some((p) => p.includes('shipped-off/rules')));
    assert.ok(displayPaths.includes('<workspace>/AGENTS.md'));
    assert.ok(displayPaths.includes('<workspace>/GEMINI.md'));
    assert.ok(displayPaths.includes('<workspace>/.agents/rules/style.md'));
    assert.ok(displayPaths.includes('<workspace>/rules/huge.md'));
    if (symlinkCreated) {
      assert.ok(!displayPaths.some((p) => p.includes('symlink-skip.md')));
    }

    // 严禁泄露用户真实主目录绝对路径前缀或临时目录绝对路径
    const homeNorm = homedir().replace(/\\/g, '/').toLowerCase();
    for (const f of breakdown.files) {
      assert.equal(f.displayPath.toLowerCase().includes(homeNorm), false);
      assert.equal(f.displayPath.includes(env.root.replace(/\\/g, '/')), false);
    }

    // SKILL.md 仅提取 frontmatter，6KB 正文不计入估算
    const alphaRec = breakdown.files.find((f) => f.displayPath === '~/.gemini/config/skills/alpha/SKILL.md');
    assert.ok(alphaRec);
    assert.ok(alphaRec.bytes < 200, `SKILL.md 应仅计算 frontmatter 字节数，实际 ${alphaRec.bytes}`);
    assert.ok(alphaRec.estimatedTokens < 100);

    // 超 512KB 文件单文件读取封顶 512KB
    const hugeRec = breakdown.files.find((f) => f.displayPath === '<workspace>/rules/huge.md');
    assert.ok(hugeRec);
    assert.equal(hugeRec.bytes, MAX_PREFIX_FILE_BYTES);

    const sumTokens = Object.values(breakdown.byKind).reduce((s, k) => s + k.tokens, 0);
    const sumBytes = Object.values(breakdown.byKind).reduce((s, k) => s + k.bytes, 0);
    assert.equal(breakdown.totalTokens, sumTokens);
    assert.equal(breakdown.totalBytes, sumBytes);
  } finally {
    env.cleanup();
  }
});

test('prefix-fingerprint: 冷扫描基线、正文编辑免误报、frontmatter/规则/MCP/config 变更检测与跨工作区窗口检索', () => {
  const env = createFingerprintEnv();
  const baseTime = Date.now() - 2 * 60 * 60 * 1000;

  try {
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 全局规则 v1');
    env.writeFile(join(env.configRoot, 'mcp_config.json'), '{"mcpServers":{"a":{}}}');
    env.writeFile(join(env.configRoot, 'config.json'), '{"plugins":{"p1":{"enabled":true}}}');
    env.writeFile(
      join(env.configRoot, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: v1 description\n---\n\n# Body v1\n'
    );
    env.writeFile(join(env.wsA, 'AGENTS.md'), '# wsA v1');
    env.writeFile(join(env.wsA, '.agents', 'rules', 'temp.md'), '# temp rule');
    env.writeFile(join(env.wsB, 'AGENTS.md'), '# wsB v1');

    // 1. 首次冷扫描建立基线：不误报全量 added
    const scan1 = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: baseTime
    });
    assert.equal(scan1.ok, true);
    assert.equal(scan1.changed, false);
    assert.equal(scan1.newChanges.length, 0);

    // 落盘 UTF-8 无 BOM
    const fpPath = getPrefixFingerprintPath(env.dataDir);
    const rawBytes = readFileSync(fpPath);
    assert.equal(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf, false);

    // 2. 幂等二次扫描：无变更
    const scan2 = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: baseTime + 5000
    });
    assert.equal(scan2.changed, false);
    assert.equal(scan2.newChanges.length, 0);

    // 3. 仅改 SKILL.md 正文：不触发 frontmatter 指纹变更
    env.writeFile(
      join(env.configRoot, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: v1 description\n---\n\n# Body v2 updated paragraphs\nmore details\n'
    );
    const scanBodyOnly = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: baseTime + 10_000
    });
    assert.equal(scanBodyOnly.changed, false);
    assert.equal(scanBodyOnly.newChanges.length, 0);

    // 4. 修改 SKILL.md frontmatter -> 精确捕获 skill modified
    env.writeFile(
      join(env.configRoot, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: v2 changed description\n---\n\n# Body v2 updated paragraphs\n'
    );
    const scanFm = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: baseTime + 20_000
    });
    assert.equal(scanFm.changed, true);
    assert.equal(scanFm.newChanges.length, 1);
    assert.equal(scanFm.newChanges[0].kind, 'skill');
    assert.equal(scanFm.newChanges[0].changeType, 'modified');

    // 5. 修改 AGENTS.md + mcp_config.json + config.json + wsB/AGENTS.md，并删除 wsA/.agents/rules/temp.md
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 全局规则 v2 新增约束说明');
    env.writeFile(join(env.configRoot, 'mcp_config.json'), '{"mcpServers":{"a":{},"b":{}}}');
    env.writeFile(join(env.configRoot, 'config.json'), '{"plugins":{"p1":{"enabled":false}}}');
    env.writeFile(join(env.wsB, 'AGENTS.md'), '# wsB v2 modified');
    unlinkSync(join(env.wsA, '.agents', 'rules', 'temp.md'));

    const tChanges = baseTime + 60_000;
    const scanMulti = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: tChanges
    });
    assert.equal(scanMulti.changed, true);
    assert.equal(scanMulti.newChanges.length, 5);
    const removed = scanMulti.newChanges.find((c) => c.changeType === 'removed');
    assert.ok(removed);
    assert.equal(removed.displayPath, '<workspace>/.agents/rules/temp.md');
    assert.ok(removed.deltaBytes < 0);

    // 6. 窗口查询（含 +-5000ms 容差）与跨工作区隔离
    const winAll = findPrefixChangeBetween(baseTime + 20_000, tChanges, { dataDir: env.dataDir });
    assert.equal(winAll.length, 6);
    assert.ok(winAll.every((item, idx) => idx === 0 || item.detectedAtMs >= winAll[idx - 1].detectedAtMs));

    const winWsA = findPrefixChangeBetween(tChanges - 1000, tChanges + 1000, {
      dataDir: env.dataDir,
      workspaceRoot: env.wsA
    });
    assert.equal(winWsA.some((c) => c.displayPath === '~/.gemini/config/AGENTS.md'), true);
    assert.equal(winWsA.some((c) => c.displayPath === '<workspace>/.agents/rules/temp.md'), true);
    assert.equal(winWsA.some((c) => c.path.replace(/\\/g, '/').includes('proj-b')), false);

    const winRemote = findPrefixChangeBetween(tChanges - 1000, tChanges + 1000, {
      dataDir: env.dataDir,
      workspaceRoot: 'vscode-remote://ssh-remote+prod/srv/repo'
    });
    assert.equal(winRemote.some((c) => c.displayPath.startsWith('~/.gemini/config/')), true);
    assert.equal(winRemote.some((c) => c.displayPath.startsWith('<workspace>/')), false);

    const winPadding = findPrefixChangeBetween(baseTime + 24_500, baseTime + 26_000, { dataDir: env.dataDir });
    assert.equal(winPadding.length, 1);
    assert.equal(winPadding[0].kind, 'skill');

    const winMiss = findPrefixChangeBetween(baseTime + 26_000, baseTime + 30_000, { dataDir: env.dataDir });
    assert.equal(winMiss.length, 0);
  } finally {
    env.cleanup();
  }
});

test('prefix-fingerprint: 7 天与 500 条变更裁剪以及坏 JSON Fail-Open', () => {
  const env = createFingerprintEnv();
  const now = Date.now();
  const day = 24 * 3600 * 1000;

  try {
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 规则');
    const baseline = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: now - 10 * day
    });

    // 构造 520 条历史变更：前 10 条超过 7 天，后 510 条在 7 天内
    const changes = [];
    for (let i = 0; i < 10; i++) {
      changes.push({
        path: 'D:/mock/AGENTS.md',
        displayPath: '~/.gemini/config/AGENTS.md',
        kind: 'rule',
        changeType: 'modified',
        prevSha256: `old-${i}`,
        nextSha256: `new-${i}`,
        deltaBytes: 10,
        deltaTokens: 3,
        detectedAtMs: now - 8 * day + i * 1000
      });
    }
    for (let i = 0; i < 510; i++) {
      changes.push({
        path: 'D:/mock/AGENTS.md',
        displayPath: '~/.gemini/config/AGENTS.md',
        kind: 'rule',
        changeType: 'modified',
        prevSha256: `recent-old-${i}`,
        nextSha256: `recent-new-${i}`,
        deltaBytes: 12,
        deltaTokens: 4,
        detectedAtMs: now - 3 * day + i * 1000
      });
    }

    writeFileSync(
      getPrefixFingerprintPath(env.dataDir),
      JSON.stringify({
        version: 1,
        updatedAt: now - 1000,
        initialized: true,
        files: baseline.snapshot.files,
        changes
      }),
      'utf8'
    );

    const res = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now
    });
    assert.equal(res.ok, true);
    assert.equal(res.newChanges.length, 0);
    assert.equal(res.snapshot.changes.length, 500);
    assert.ok(res.snapshot.changes.every((c) => c.detectedAtMs >= now - 7 * day));
    assert.equal(res.snapshot.changes[0].prevSha256, 'recent-old-10');
    assert.equal(res.snapshot.changes[499].prevSha256, 'recent-old-509');

    // 损坏 JSON Fail-Open
    writeFileSync(getPrefixFingerprintPath(env.dataDir), '{broken-fingerprint-json', 'utf8');
    assert.deepEqual(findPrefixChangeBetween(now - 60_000, now, { dataDir: env.dataDir }), []);
    const repaired = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: now + 1000
    });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.newChanges.length, 0);
  } finally {
    env.cleanup();
  }
});

test('prefix-fingerprint: classifyCacheDrop 覆盖全量 11 类诱因与优先级顺序', () => {
  const baseCurr = {
    modelName: 'Gemini 4 Neon (XHigh)',
    providerInputTokens: 100000,
    cacheReadTokens: 0
  };
  const basePrev = {
    modelName: 'Gemini 4 Neon (XHigh)',
    lastCtxTokens: 90000
  };
  const mkChange = (kind, displayPath, deltaTokens = 200) => ({
    path: `C:/mock/${displayPath}`,
    displayPath,
    kind,
    changeType: 'modified',
    prevSha256: 'aaa',
    nextSha256: 'bbb',
    deltaBytes: 500,
    deltaTokens,
    detectedAtMs: 10000
  });

  // 1. first_switch
  const c1 = classifyCacheDrop({ prevGen: null, currGen: baseCurr, currTsMs: 20000 });
  assert.equal(c1.cause, 'first_switch');
  assert.equal(c1.label, CACHE_DROP_LABELS.first_switch);
  assert.equal(c1.confidence, 'high');
  assert.equal(c1.prevCtxTokens, 0);
  assert.equal(c1.currCtxTokens, 100000);
  assert.ok(c1.estimatedWasteUsd > 0.25);

  // 2. server_restart（优先级高于 compaction 与 prefixChanges）
  const c2 = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    transcriptSignals: { serverRestart: true, compaction: true },
    prefixChanges: [mkChange('rule', '~/.gemini/config/AGENTS.md')]
  });
  assert.equal(c2.cause, 'server_restart');
  assert.equal(c2.confidence, 'high');

  // 3. compaction
  const c3 = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    transcriptSignals: { compaction: true, settingsChange: true }
  });
  assert.equal(c3.cause, 'compaction');
  assert.equal(c3.confidence, 'high');

  // 4. settings_change
  const c4 = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    transcriptSignals: { settingsChange: true }
  });
  assert.equal(c4.cause, 'settings_change');
  assert.equal(c4.confidence, 'high');

  // 5a-5d. 四类 prefix_*_changed，detail 精确包含变动文件 displayPath
  const cRule = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    idleMinutes: 2,
    prefixChanges: [mkChange('rule', '<workspace>/AGENTS.md')]
  });
  assert.equal(cRule.cause, 'prefix_rule_changed');
  assert.equal(cRule.confidence, 'high');
  assert.match(cRule.detail, /<workspace>\/AGENTS\.md/);

  const cSkill = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    idleMinutes: 2,
    prefixChanges: [mkChange('skill', '~/.gemini/config/skills/demo/SKILL.md')]
  });
  assert.equal(cSkill.cause, 'prefix_skill_changed');
  assert.match(cSkill.detail, /skills\/demo\/SKILL\.md/);

  const cPlugin = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    idleMinutes: 2,
    prefixChanges: [
      mkChange('plugin', '~/.gemini/config/config.json', 2),
      mkChange('rule', '~/.gemini/config/plugins/demo/rules/AGENTS.md', -1200)
    ]
  });
  assert.equal(cPlugin.cause, 'prefix_plugin_changed');
  assert.match(cPlugin.detail, /config\.json/);

  const cMcp = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    idleMinutes: 2,
    prefixChanges: [mkChange('mcp', '~/.gemini/config/mcp_config.json')]
  });
  assert.equal(cMcp.cause, 'prefix_mcp_changed');
  assert.match(cMcp.detail, /mcp_config\.json/);

  // 6. idle_ttl（默认阈值 10 分钟，优先级高于 hasNewImage；8 分钟仍归 upstream_eviction，11 分钟归 idle_ttl）
  const cIdle = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    prevTsMs: 1000,
    currTsMs: 1000 + 11 * 60 * 1000,
    transcriptSignals: { hasNewImage: true }
  });
  assert.equal(cIdle.cause, 'idle_ttl');
  assert.equal(cIdle.confidence, 'high');

  const cShortGap = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    prevTsMs: 1000,
    currTsMs: 1000 + 8 * 60 * 1000
  });
  assert.equal(cShortGap.cause, 'upstream_eviction');

  // 7. image_attachment（满足 minDropCtxTokens）与低于阈值回退 upstream_eviction
  const cImg = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    idleMinutes: 1.5,
    transcriptSignals: { hasNewImage: true },
    minDropCtxTokens: 50000
  });
  assert.equal(cImg.cause, 'image_attachment');
  assert.equal(cImg.confidence, 'medium');

  const cImgBelow = classifyCacheDrop({
    prevGen: basePrev,
    currGen: { modelName: 'Gemini 4 Neon (XHigh)', providerInputTokens: 20000, cacheReadTokens: 0 },
    idleMinutes: 1.5,
    transcriptSignals: { hasNewImage: true },
    minDropCtxTokens: 50000
  });
  assert.equal(cImgBelow.cause, 'upstream_eviction');

  // 8. upstream_eviction
  const cUpstream = classifyCacheDrop({
    prevGen: basePrev,
    currGen: baseCurr,
    idleMinutes: 1.2
  });
  assert.equal(cUpstream.cause, 'upstream_eviction');
  assert.ok(cUpstream.confidence === 'low' || cUpstream.confidence === 'medium');
});

test('prefix-fingerprint + cache-monitor: 统一口径下规则/图片归因计入可解释掉缓存，仅 upstream_eviction 写异常事件', () => {
  const env = createFingerprintEnv();
  const now = Date.now();
  const min = 60 * 1000;

  try {
    // 1. 建立初始前缀基线，并在会话 1 两次调用间修改全局 AGENTS.md
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 规则基线 v1');
    scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: now - 10 * min
    });

    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 规则修改 v2 触发缓存重建');
    scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: now - 3 * min
    });

    env.writeConvDb('conv-rule-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: now - 5 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 5000, cacheReadTokens: 80000, stepIndex: 3, ts: now - 4 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 90000, cacheReadTokens: 0, stepIndex: 5, ts: now - 2 * min }
    ]);

    // 2. 会话 2：无前缀修改但新增图片附件
    env.writeConvDb('conv-img-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 70000, cacheReadTokens: 0, stepIndex: 1, ts: now - 9 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 4000, cacheReadTokens: 70000, stepIndex: 3, ts: now - 8 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 82000, cacheReadTokens: 0, stepIndex: 5, ts: now - 6.5 * min }
    ]);
    env.writeTranscript('conv-img-drop', [
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'ok' },
      { step_index: 4, type: 'USER_INPUT', content: '', media: [{ mime_type: 'image/png', uri: 'file:///demo.png' }] },
      { step_index: 5, type: 'PLANNER_RESPONSE', content: 'analyzed' }
    ]);

    // 3. 会话 3：无前缀变更、无图片、短间隔突发掉 0 -> upstream_eviction 才触发异常事件
    env.writeConvDb('conv-upstream-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 75000, cacheReadTokens: 0, stepIndex: 1, ts: now - 15 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 3000, cacheReadTokens: 75000, stepIndex: 3, ts: now - 14 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 84000, cacheReadTokens: 0, stepIndex: 5, ts: now - 12 * min }
    ]);

    const scanRes = scanCacheTelemetryOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now
    });
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.newUnexpectedDrops, 1);
    assert.equal(scanRes.stats.summary24h.idleOrRestartDrops, 2);
    assert.equal(scanRes.stats.summary24h.unexpectedDrops, 1);

    const events = readEvents({ dataDir: env.dataDir, event: 'CacheMonitor' });
    assert.equal(events.length, 1);
    assert.equal(events[0].conversationId, 'conv-upstream-drop');
    assert.equal(events[0].rule, 'cache_unexpected_drop');
    assert.match(events[0].reason, /上游驱逐或重试/);
  } finally {
    env.cleanup();
  }
});

test('prefix-fingerprint R1 回归: M2 历史时间窗不随墙钟裁剪、M3 null 回退 ctxTokens、M5 跳过远端工作区 URI', () => {
  const env = createFingerprintEnv();
  try {
    // [M2] 历史固定时间（远早于当前墙钟 7 天），findPrefixChangeBetween 仍可命中历史记录
    const oldNow = Date.UTC(2025, 0, 1, 12, 0, 0);
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# historical v1');
    const base = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: oldNow
    });
    assert.equal(base.ok, true);

    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# historical v2 changed');
    const changed = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: oldNow + 60_000
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.newChanges.length, 1);

    const histHits = findPrefixChangeBetween(oldNow + 50_000, oldNow + 70_000, { dataDir: env.dataDir });
    assert.ok(histHits.length >= 1, 'findPrefixChangeBetween 不应以 Date.now() 裁剪 7 天前历史变更');
    assert.equal(histHits[0].displayPath, '~/.gemini/config/AGENTS.md');

    // [M3] providerInputTokens: null 不得短路为 0，应回退到 ctxTokens / contextUsedTokens
    const nullFallbackAttr = classifyCacheDrop({
      prevGen: { providerInputTokens: null, ctxTokens: 90000 },
      currGen: {
        modelName: 'Gemini 4 Neon (XHigh)',
        providerInputTokens: null,
        ctxTokens: 100000,
        cacheReadTokens: 0
      },
      idleMinutes: 1,
      transcriptSignals: { hasNewImage: true }
    });
    assert.equal(nullFallbackAttr.cause, 'image_attachment');
    assert.equal(nullFallbackAttr.prevCtxTokens, 90000);
    assert.equal(nullFallbackAttr.currCtxTokens, 100000);
    assert.ok(nullFallbackAttr.estimatedWasteUsd > 0.25);

    // 显式数字 0 仍保留为 0（不可被当作缺失）
    const explicitZeroAttr = classifyCacheDrop({
      prevGen: { providerInputTokens: 0, ctxTokens: 90000 },
      currGen: {
        modelName: 'Gemini 4 Neon (XHigh)',
        providerInputTokens: 0,
        ctxTokens: 100000,
        cacheReadTokens: 0
      },
      idleMinutes: 1,
      transcriptSignals: { hasNewImage: true }
    });
    assert.equal(explicitZeroAttr.prevCtxTokens, 0);
    assert.equal(explicitZeroAttr.currCtxTokens, 0);
    assert.equal(explicitZeroAttr.cause, 'upstream_eviction');

    // [M5] resolveAutoWorkspaceRoots 应读取原始 workspaceUris 并跳过 vscode-remote:// 即使本机存在同名路径
    env.writeFile(join(env.wsA, 'AGENTS.md'), '# Local WS A rule');
    const sumDb = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT,
        last_modified_time TEXT
      );
    `);
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
      'conv-remote-ws',
      JSON.stringify([`vscode-remote://ssh-remote+box/${env.wsA.replace(/\\/g, '/')}`]),
      new Date().toISOString()
    );
    sumDb.close();

    const remoteScan = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now: Date.now()
    });
    assert.equal(remoteScan.ok, true);
    assert.equal(
      remoteScan.breakdown.files.some((f) => f.displayPath.startsWith('<workspace>/')),
      false,
      '远端 vscode-remote:// URI 不得被误当作本机工作区扫描'
    );
  } finally {
    env.cleanup();
  }
});

test('prefix-fingerprint: 历史快照持久化、6h 节流与 60 条裁剪及 findHistoricalPrefixBreakdown 工作区回溯', () => {
  const env = createFingerprintEnv();
  const hour = 3600 * 1000;
  const day = 24 * hour;
  const t0 = Date.UTC(2026, 10, 20, 8, 0, 0);

  try {
    env.writeFile(join(env.configRoot, 'AGENTS.md'), '# 全局规则 v1');
    env.writeFile(join(env.wsA, 'AGENTS.md'), '# 项目 A 规则 v1');
    env.writeFile(join(env.wsB, 'AGENTS.md'), '# 项目 B 规则 v1');

    // 1. 首次冷扫写入基线快照
    const s1 = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: t0
    });
    assert.equal(s1.ok, true);
    assert.equal(s1.snapshot.snapshots.length, 1);
    const snap1Tokens = s1.snapshot.snapshots[0].totalTokens;

    // 2. 间隔 < 6 小时且无指纹变化 -> 不追加冗余快照
    const s2 = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: t0 + 2 * hour
    });
    assert.equal(s2.snapshot.snapshots.length, 1);

    // 3. 间隔 >= 6 小时 -> 追加周期快照
    const t6h = t0 + 6 * hour;
    const s3 = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: t6h
    });
    assert.equal(s3.snapshot.snapshots.length, 2);

    // 4. 修改 wsA 规则触发变更 -> 即使 < 6 小时也立即追加新快照
    const tChanged = t6h + 60_000;
    env.writeFile(join(env.wsA, 'AGENTS.md'), '# 项目 A 规则大幅扩写 v2\n' + '详细规范条目。\n'.repeat(80));
    const s4 = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: tChanged
    });
    assert.equal(s4.changed, true);
    assert.equal(s4.snapshot.snapshots.length, 3);
    assert.ok(s4.snapshot.snapshots[2].totalTokens > snap1Tokens);

    // 5. findHistoricalPrefixBreakdown 按 targetTsMs 精确回溯并按 workspaceRoot 隔离
    const histBeforeChange = findHistoricalPrefixBreakdown(t0 + 30_000, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoot: env.wsA
    });
    assert.equal(histBeforeChange.source, 'historical');
    assert.equal(histBeforeChange.breakdown.byKind.rule.count, 2); // global + wsA
    assert.ok(histBeforeChange.breakdown.files.every((f) => !f.path.replace(/\\/g, '/').includes('proj-b')));

    const histAfterChange = findHistoricalPrefixBreakdown(tChanged + 10_000, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoot: env.wsA
    });
    assert.equal(histAfterChange.source, 'historical');
    assert.ok(histAfterChange.breakdown.totalTokens > histBeforeChange.breakdown.totalTokens);
    assert.equal(histAfterChange.breakdown.byKind.rule.count, 2);

    // 无 workspaceRoot 或远端 URI 时仅包含全局/插件文件，不含任何 <workspace>/
    const histGlobalOnly = findHistoricalPrefixBreakdown(tChanged + 10_000, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir
    });
    assert.equal(histGlobalOnly.source, 'historical');
    assert.equal(histGlobalOnly.breakdown.byKind.rule.count, 1);

    const histRemote = findHistoricalPrefixBreakdown(tChanged + 10_000, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoot: 'vscode-remote://ssh-remote+dev/srv/app'
    });
    assert.equal(histRemote.source, 'historical');
    assert.equal(histRemote.breakdown.byKind.rule.count, 1);

    // 目标时间早于最早快照 -> 回退当前实时扫描并标记 source: 'current'
    const tooEarly = findHistoricalPrefixBreakdown(t0 - 10_000, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoot: env.wsA
    });
    assert.equal(tooEarly.source, 'current');
    assert.equal(tooEarly.breakdown.totalTokens, histAfterChange.breakdown.totalTokens);

    // 6. 验证 7 天与 60 条快照上限裁剪
    const fpPath = getPrefixFingerprintPath(env.dataDir);
    const saved = JSON.parse(readFileSync(fpPath, 'utf8'));
    const manySnapshots = [];
    for (let i = 0; i < 65; i++) {
      manySnapshots.push({
        tsMs: tChanged + i * 1000,
        files: saved.snapshots[0].files
      });
    }
    // 加 2 条超过 7 天的旧快照
    manySnapshots.unshift({ tsMs: tChanged - 8 * day, files: saved.snapshots[0].files });
    saved.snapshots = manySnapshots;
    writeFileSync(fpPath, JSON.stringify(saved), 'utf8');

    const prunedRes = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoots: [env.wsA, env.wsB],
      now: tChanged + 70_000
    });
    assert.equal(prunedRes.snapshot.snapshots.length, 60);
    assert.ok(prunedRes.snapshot.snapshots.every((sp) => sp.tsMs >= tChanged + 70_000 - 7 * day));
    assert.ok(prunedRes.snapshot.snapshots.every((sp, idx) => idx === 0 || sp.tsMs >= prunedRes.snapshot.snapshots[idx - 1].tsMs));

    // 7. 坏 JSON Fail-Open 回退 current
    writeFileSync(fpPath, '{broken-json', 'utf8');
    const brokenFallback = findHistoricalPrefixBreakdown(tChanged, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoot: env.wsA
    });
    assert.equal(brokenFallback.source, 'current');
    assert.ok(brokenFallback.breakdown.totalTokens > 0);
  } finally {
    env.cleanup();
  }
});

test('prefix-fingerprint: discoverLocalToolSources 只读探测全局与已启用插件 MCP 映射及 Fail-Open', () => {
  const env = createFingerprintEnv();
  try {
    env.writeFile(
      join(env.configRoot, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { filesystem: { command: 'node' }, gitmcp: { command: 'npx' } } })
    );
    env.writeFile(
      join(env.configRoot, 'config.json'),
      JSON.stringify({
        plugins: {
          'agy-fast': { enabled: true },
          'disabled-plug': { enabled: false }
        }
      })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'agy-fast', 'plugin.json'),
      JSON.stringify({ name: 'agy-fast-plugin' })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'agy-fast', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'agy-fast': { command: 'node' } } })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'default-on', 'plugin.json'),
      JSON.stringify({ name: 'tiangong' })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'default-on', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { tiangong: { command: 'node' } } })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'disabled-plug', 'plugin.json'),
      JSON.stringify({ name: 'disabled-plug' })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'disabled-plug', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'blocked-srv': { command: 'node' } } })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'meta-off', 'plugin.json'),
      JSON.stringify({ name: 'meta-off', disabled: true })
    );
    env.writeFile(
      join(env.configRoot, 'plugins', 'meta-off', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'meta-off-srv': { command: 'node' } } })
    );

    const sources = discoverLocalToolSources({ appDataDir: env.appDataDir });
    assert.deepEqual(sources.mcpServers, ['agy-fast', 'filesystem', 'gitmcp', 'tiangong']);
    assert.equal(sources.pluginMcpMap.get('agy-fast'), 'agy-fast-plugin');
    assert.equal(sources.pluginMcpMap.get('tiangong'), 'tiangong');
    assert.equal(sources.pluginMcpMap.has('filesystem'), false);
    assert.equal(sources.pluginMcpMap.has('blocked-srv'), false);
    assert.equal(sources.pluginMcpMap.has('meta-off-srv'), false);

    // 显式 configRoot 且目录不存在/坏 JSON 时 Fail-Open 返回空结果
    env.writeFile(join(env.configRoot, 'mcp_config.json'), '{bad-json');
    const badRes = discoverLocalToolSources({ configRoot: join(env.root, 'nonexistent-config') });
    assert.deepEqual(badRes.mcpServers, []);
    assert.equal(badRes.pluginMcpMap.size, 0);
  } finally {
    env.cleanup();
  }
});
