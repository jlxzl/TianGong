/**
 * 天工 DSH 插件包入口。
 *
 * 真正的实现由 scripts/build-dsh.mjs 从 src/hosts/dsh/index.mjs 打包到 dist/host.mjs；
 * 本文件不转发，而是先完成全部注册再统一导出，保证 DSH Loader 看到稳定的入口形状。
 */

import * as host from './dist/host.mjs';

export const name = host.name;
export const inject = host.inject;
export const apply = host.apply;
