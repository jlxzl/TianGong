/**
 * 天工（TianGong）旧版接力 CLI 退役过渡兼容桩（打包至 dist/relay-cli.mjs）
 * - v1.13.0 已将长任务换脑升级为 Sidecar 外部自动换脑并退役 /relay 技能；
 * - 保留本最小兼容桩仅用于平滑兼容 v1.12.0 及更早存量客户端热更新校验（其 REQUIRED_CORE_FILES 硬校验 dist/relay-cli.mjs），
 *   待存量客户端完成过渡后可在后续版本安全彻底清理。
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELAY_CLI_RETIRED_MESSAGE = 'relay-cli.mjs 已在天工 v1.13.0 退役：长任务换脑已升级为 Sidecar 外部自动换脑，请使用 blueprint-cli.mjs 驱动工程蓝图，或在普通会话使用 /handoff。';

export function runRelayCli(argv = process.argv.slice(2), opts = {}) {
  const list = Array.isArray(argv) ? argv : [];
  const writeOut = typeof opts?.stdout === 'function' ? opts.stdout : (text) => process.stdout.write(text);
  const writeErr = typeof opts?.stderr === 'function' ? opts.stderr : (text) => process.stderr.write(text);
  const wantsJson = list.includes('--json');

  if (wantsJson) {
    writeOut(`${JSON.stringify({
      ok: false,
      deprecated: true,
      code: 'RELAY_CLI_RETIRED',
      message: RELAY_CLI_RETIRED_MESSAGE
    })}\n`);
  } else {
    writeErr(`[天工] ${RELAY_CLI_RETIRED_MESSAGE}\n`);
  }
  return 1;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  process.exitCode = runRelayCli();
}
