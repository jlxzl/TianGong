/**
 * 天工（TianGong）记忆 FTS5 索引头富化与 OOS 域外负样本评测单元测试
 * 全部在隔离临时 dataDir 中执行，零外部依赖
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  searchMemories,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { replayOosNegativeSamples } from '../scripts/lib/memory-replay.mjs';

const tempDirs = [];
function makeTempDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-oos-fts-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'db'), { recursive: true });
  return dir;
}

test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('FTS5 索引头富化：支持去连字符空格分词与 memory_type 中英同义标签召回', () => {
  const dataDir = makeTempDataDir();
  const ws = 'ws-fts-enrich';
  const saved = upsertProjectMemory({
    workspaceHash: ws,
    memoryType: 'lesson',
    title: 'skill-audit-cli 参数边界与 scripts/build-targets.mjs 校验',
    guidance: '新增次级 CLI 后必须同步更新构建与分发清单。',
    why: '防止热更新缺失次级脚本',
    howToApply: '执行构建并通过单测'
  }, { dataDir, skipIfLocked: false });

  assert.ok(saved?.id > 0);

  // 原文含连字符 skill-audit-cli，用空格分词 "skill audit" 亦可经 FTS 富化召回且走 FTS 非 LIKE 降级
  const byUnslugged = searchMemories({ query: 'skill audit', workspaceHash: ws, dataDir });
  assert.equal(byUnslugged.degradedLike, false, '3 字符以上查询应命中 FTS5 而非 LIKE 降级');
  assert.ok(byUnslugged.items.some((m) => m.id === saved.id), '去连字符空格分词应命中富化索引');

  // 原文未出现“避坑经验”，通过 memory_type=lesson 的中文 4 字标签可被 FTS5 trigram 召回
  const byTypeSynonym = searchMemories({ query: '避坑经验', workspaceHash: ws, dataDir });
  assert.equal(byTypeSynonym.degradedLike, false);
  assert.ok(byTypeSynonym.items.some((m) => m.id === saved.id), 'memory_type 中文同义词应命中富化索引');
});

test('replayOosNegativeSamples：域外负样本零误召回，缺 workspaceHash 时覆盖全部工作区项目记忆', () => {
  const dataDir = makeTempDataDir();
  const ws = 'ws-oos-eval';
  upsertProjectMemory({
    workspaceHash: ws,
    memoryType: 'project',
    title: 'repo-watch 项目清单安全防线',
    guidance: '严禁把明文凭据或本机路径写入项目对标清单。',
    why: '防止公开仓库泄露',
    howToApply: '写盘前校验并按需使用 --local 排除出 Git'
  }, { dataDir, skipIfLocked: false });

  // 纯域外负样本应零误命中（FPR = 0）
  const clean = replayOosNegativeSamples({ dataDir, workspaceHash: ws });
  assert.equal(clean.falsePositives, 0, JSON.stringify(clean.results));
  assert.equal(clean.fpr, 0);
  assert.equal(clean.allPassed, true);

  // 未传 workspaceHash（如 --snapshot 模式）必须自动扫描全工作区项目记忆，不可静默漏检
  const allWsHit = replayOosNegativeSamples({
    dataDir,
    samples: [{ query: 'repo-watch', note: '验证不传 workspaceHash 仍能扫到项目记忆' }],
    maxFpr: 0
  });
  assert.equal(allWsHit.falsePositives, 1, '未传 workspaceHash 时应开启 allWorkspaces 命中项目级记忆');
  assert.equal(allWsHit.allPassed, false);

  // 非法 maxFpr 显式报错而非静默归零
  assert.throws(() => replayOosNegativeSamples({ dataDir, maxFpr: 'abc' }), /maxFpr/);

  // 故意混入 1 条必中样本验证 FPR 统计逻辑正确
  const mixed = replayOosNegativeSamples({
    dataDir,
    workspaceHash: ws,
    samples: [
      { query: 'best pizza downtown', note: '域外' },
      { query: 'repo-watch', note: '域内故意触发' }
    ],
    maxFpr: 0
  });
  assert.equal(mixed.total, 2);
  assert.equal(mixed.falsePositives, 1);
  assert.equal(mixed.fpr, 0.5);
  assert.equal(mixed.allPassed, false);
});
