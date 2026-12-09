import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_NUMBER_FORMAT,
  NUMBER_FORMAT_MODES,
  formatCompactCount,
  formatExactInt,
  formatOverviewTokens,
  formatQuotaCompactTokens,
  formatTokens,
  formatTokensCompact,
  getNumberFormatMode,
  sanitizeNumberFormat,
  setNumberFormatMode
} from '../src/core/number-format.mjs';
import { buildCapabilitiesSnapshot } from '../src/core/runtime-overview.mjs';
import { cloneDefaults } from '../src/core/settings.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('number-format: 国际三位制（en）与中文万进制（zh）全函数边界与进位准确无误', () => {
  assert.deepEqual(NUMBER_FORMAT_MODES, ['en', 'zh']);
  assert.equal(DEFAULT_NUMBER_FORMAT, 'en');
  assert.equal(sanitizeNumberFormat('en'), 'en');
  assert.equal(sanitizeNumberFormat('zh'), 'zh');
  assert.equal(sanitizeNumberFormat('invalid'), 'en');
  assert.equal(sanitizeNumberFormat(null, 'zh'), 'zh');

  // 1. 精确整数分节：en 三位逗号 vs zh 四位逗号
  assert.equal(formatExactInt(0, 'en'), '0');
  assert.equal(formatExactInt(0, 'zh'), '0');
  assert.equal(formatExactInt(9999, 'en'), '9,999');
  assert.equal(formatExactInt(9999, 'zh'), '9999');
  assert.equal(formatExactInt(10_000, 'en'), '10,000');
  assert.equal(formatExactInt(10_000, 'zh'), '1,0000');
  assert.equal(formatExactInt(1_234_567, 'en'), '1,234,567');
  assert.equal(formatExactInt(1_234_567, 'zh'), '123,4567');
  assert.equal(formatExactInt(-123_456_789, 'en'), '-123,456,789');
  assert.equal(formatExactInt(-123_456_789, 'zh'), '-1,2345,6789');
  assert.equal(formatExactInt(-0.1, 'zh'), '0');

  // 2. 常规 Token 格式化（formatTokens）
  assert.equal(formatTokens(850, 'en'), '850');
  assert.equal(formatTokens(850, 'zh'), '850');
  assert.equal(formatTokens(9_860, 'en'), '9.9k');
  assert.equal(formatTokens(9_860, 'zh'), '9860');
  assert.equal(formatTokens(12_300, 'en'), '12.3k');
  assert.equal(formatTokens(12_300, 'zh'), '1.2万');
  assert.equal(formatTokens(160_000, 'en'), '160k');
  assert.equal(formatTokens(160_000, 'zh'), '16.0万');
  assert.equal(formatTokens(1_250_000, 'en'), '1.25M');
  assert.equal(formatTokens(1_250_000, 'zh'), '125万');
  assert.equal(formatTokens(125_000_000, 'en'), '125.00M');
  assert.equal(formatTokens(125_000_000, 'zh'), '1.25亿');
  assert.equal(formatTokens(1_500_000_000, 'en'), '1.50B');
  assert.equal(formatTokens(1_500_000_000, 'zh'), '15.00亿');
  assert.equal(formatTokens(1_200_000_000_000, 'zh'), '1.20万亿');
  assert.equal(formatTokens(-25_000, 'en'), '-25.0k');
  assert.equal(formatTokens(-25_000, 'zh'), '-2.5万');

  // 3. 紧凑 Token（formatTokensCompact）
  assert.equal(formatTokensCompact(1_500_000, 'en'), '1.5M');
  assert.equal(formatTokensCompact(1_500_000, 'zh'), '150万');
  assert.equal(formatTokensCompact(120_000_000, 'en'), '120M');
  assert.equal(formatTokensCompact(120_000_000, 'zh'), '1.2亿');
  assert.equal(formatTokensCompact(2_400_000_000, 'en'), '2.4B');
  assert.equal(formatTokensCompact(2_400_000_000, 'zh'), '24.0亿');

  // 4. 额度历史紧凑 Token（formatQuotaCompactTokens）
  assert.equal(formatQuotaCompactTokens(0, 'en'), '0');
  assert.equal(formatQuotaCompactTokens(0, 'zh'), '0');
  assert.equal(formatQuotaCompactTokens(12_500, 'en'), '12.5K');
  assert.equal(formatQuotaCompactTokens(12_500, 'zh'), '1.3万');
  assert.equal(formatQuotaCompactTokens(15_600_000, 'en'), '15.6M');
  assert.equal(formatQuotaCompactTokens(15_600_000, 'zh'), '1560.0万');
  assert.equal(formatQuotaCompactTokens(230_000_000, 'zh'), '2.30亿');
  assert.equal(formatQuotaCompactTokens(1_200_000_000, 'en'), '1.20B');

  // 5. 右侧概览卡 Token（formatOverviewTokens）
  assert.equal(formatOverviewTokens(9_850, 'en'), '9,850');
  assert.equal(formatOverviewTokens(9_850, 'zh'), '9850');
  assert.equal(formatOverviewTokens(12_500, 'en'), '12.5k');
  assert.equal(formatOverviewTokens(12_500, 'zh'), '1.3万');
  assert.equal(formatOverviewTokens(200_000, 'en'), '200k');
  assert.equal(formatOverviewTokens(200_000, 'zh'), '20万');
  assert.equal(formatOverviewTokens(1_500_000, 'en'), '1.5M');
  assert.equal(formatOverviewTokens(1_500_000, 'zh'), '150万');
  assert.equal(formatOverviewTokens(150_000_000, 'zh'), '1.5亿');

  // 6. 后端摘要紧凑计数（formatCompactCount）
  assert.equal(formatCompactCount(150_000, 'en'), '150.0k');
  assert.equal(formatCompactCount(150_000, 'zh'), '15.0万');
  assert.equal(formatCompactCount(2_500_000, 'en'), '2.50M');
  assert.equal(formatCompactCount(2_500_000, 'zh'), '250.0万');
  assert.equal(formatCompactCount(120_000_000, 'zh'), '1.20亿');

  // 7. 全局运行期模式切换
  try {
    setNumberFormatMode('en');
    assert.equal(getNumberFormatMode(), 'en');
    assert.equal(formatTokens(160_000), '160k');
    assert.equal(setNumberFormatMode('zh'), true);
    assert.equal(setNumberFormatMode('zh'), false);
    assert.equal(formatTokens(160_000), '16.0万');
    assert.equal(formatExactInt(123_456), '12,3456');
  } finally {
    setNumberFormatMode('en');
  }
});

test('buildCapabilitiesSnapshot: 已移除 SessionStart，Hooks 仅保留 3 项且按需注入预览准确', () => {
  const settings = cloneDefaults();
  const capDefault = buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings });
  const hookEvents = capDefault.hooks.map((h) => h.event);
  assert.deepEqual(hookEvents, ['PreToolUse', 'PreInvocation', 'Stop']);
  assert.equal(capDefault.hooks.every((h) => h.configured && h.active), true);
  assert.match(capDefault.injectedPromptPreview, /通道 A：触发 \/swarm 或活跃 Swarm 会话时由 PreInvocation 按需注入/);
  assert.match(capDefault.injectedPromptPreview, /普通单会话完全静默、零开局注入/);

  const settingsOff = cloneDefaults();
  settingsOff.modules.quotaGuard.liveVerification.enabled = false;
  const capOff = buildCapabilitiesSnapshot({ pluginRoot: ROOT_DIR, settings: settingsOff });
  assert.match(capOff.injectedPromptPreview, /【天工实时覆写】实机流程验证: 关闭/);
});
