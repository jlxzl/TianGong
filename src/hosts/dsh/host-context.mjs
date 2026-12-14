/**
 * DSH 宿主上下文：把「当前宿主是谁、数据放哪、配置如何读」固化在一处。
 *
 * 天工共享核心要求宿主信息显式传入，禁止靠当前目录或已安装软件推断宿主；
 * 本模块只负责把 DSH 提供的环境事实规范化，不读写业务数据。
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveTiangongHome, TIANGONG_HOME_DIRNAME } from '../../core/tiangong-home.mjs';

export const DSH_HOST_ID = 'dsh';
export const DSH_DATA_DIR_ENV = 'TIANGONG_DSH_DATA';
export const DSH_HOME_ENV = 'DSH_HOME';
export const DSH_PROFILE_ENV = 'DSH_PROFILE';

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** DSH 用户目录：显式 > DSH_HOME > ~/.dsh */
export function resolveDshHome(opts = {}) {
  const explicit = cleanString(opts.dshHome);
  if (explicit) return resolve(explicit);
  const envHome = cleanString(process.env[DSH_HOME_ENV]);
  if (envHome) return resolve(envHome);
  return join(homedir(), '.dsh');
}

/** 当前 DSH profile 名；未由 profile 启动时为空串，不假定为 desktop 或 web。 */
export function resolveDshProfile(opts = {}) {
  return cleanString(opts.profile) || cleanString(process.env[DSH_PROFILE_ENV]);
}

/**
 * 插件数据目录：显式配置 > TIANGONG_DSH_DATA > <DSH_HOME>/tiangong/plugin-data/<profile|default>。
 * 该目录只放宿主侧状态（配置、索引、缓存、用量），项目经验与记忆原件留在天工共享库。
 */
export function resolveDshDataDir(opts = {}) {
  const explicit = cleanString(opts.dataDir);
  if (explicit) return resolve(explicit);
  const envData = cleanString(process.env[DSH_DATA_DIR_ENV]);
  if (envData) return resolve(envData);
  const profile = resolveDshProfile(opts) || 'default';
  return join(resolveDshHome(opts), 'tiangong', 'plugin-data', profile);
}

/** 天工共享库：与 AG 共用 ~/.tiangong（或 TIANGONG_HOME）。 */
export function resolveSharedTiangongHome(opts = {}) {
  return resolveTiangongHome({ tiangongHome: opts.tiangongHome });
}

/**
 * 组装宿主上下文。所有字段都是普通值，便于序列化进测试与诊断。
 * @param {{ dataDir?: string, tiangongHome?: string, profile?: string, dshHome?: string, version?: string, dshVersion?: string }} [overrides]
 */
export function createDshHostContext(overrides = {}) {
  const profile = resolveDshProfile(overrides);
  const dshHome = resolveDshHome(overrides);
  const dataDir = resolveDshDataDir({ ...overrides, profile, dshHome });
  const tiangongHome = resolveSharedTiangongHome(overrides);
  return Object.freeze({
    hostId: DSH_HOST_ID,
    profile,
    dshHome,
    dataDir,
    tiangongHome,
    versions: Object.freeze({
      plugin: cleanString(overrides.version) || '0.0.0',
      dsh: cleanString(overrides.dshVersion),
      node: process.version
    })
  });
}

/** 只用于诊断输出的脱敏宿主摘要：不含完整主目录与密钥。 */
export function describeDshHostContext(context) {
  const ctx = context || {};
  return {
    hostId: DSH_HOST_ID,
    profile: ctx.profile || '(none)',
    tiangongHome: String(ctx.tiangongHome || '').split(/[\\/]/).pop() || TIANGONG_HOME_DIRNAME,
    pluginVersion: ctx.versions?.plugin || '0.0.0',
    dshVersion: ctx.versions?.dsh || '',
    node: ctx.versions?.node || process.version
  };
}
