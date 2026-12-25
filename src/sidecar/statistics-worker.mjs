/**
 * 天工（TianGong）独立轻量统计子进程入口（零前端内联资产、零 CDP/HTTP 服务依赖）
 * - 由 createStatistics 按需或空闲预热 fork，避免每个统计子进程重复加载 2.5MB 主 Sidecar 产物
 */
import { serveStatistics } from './statistics.mjs';

if (process.send && process.argv[2] === '--tiangong-statistics') {
  serveStatistics();
}
