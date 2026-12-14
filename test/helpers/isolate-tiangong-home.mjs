/**
 * 测试隔离预载：为当前测试进程指定临时天工目录，并开启「每个显式插件数据目录各带一个嵌套天工目录」隔离，
 * 保证单元测试绝不读写本机真实的 ~/.tiangong；同时把 Claude 配置目录（CLAUDE_CONFIG_DIR）指向一个不存在的临时路径，
 * 保证外部来源检测与检索不碰本机真实的 ~/.claude。npm test 通过 --import 挂载；涉及天工目录的测试文件首行也会显式导入。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// 单测默认按 Antigravity 宿主运行：显式注册本地数据库读取能力，保证直调路径（不经过调度器）行为与重构前一致
import '../../src/core/host-facts-antigravity.mjs';

if (!globalThis.__tiangongTestHomeIsolated) {
  globalThis.__tiangongTestHomeIsolated = true;
  const home = mkdtempSync(join(tmpdir(), 'tg-test-home-'));
  process.env.TIANGONG_HOME = home;
  process.env.TIANGONG_HOME_PER_DATA_DIR = '1';
  process.env.CLAUDE_CONFIG_DIR = join(home, 'no-claude-config');
  process.on('exit', () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败忽略
    }
  });
}
