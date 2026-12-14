/**
 * Sculta 3D 调用层（E08 的无引擎部分）。
 *
 * 引擎用外部 CLI（本地 `sculta` 或 `npx -y sculta-3d`），本模块只做三件事：
 * - 探测可用入口（本机没有就是不支持，明确报出来，不假装）；
 * - 规整命令与参数（拒绝拼接任意 shell，参数一律数组传递）；
 * - 解析 `lint --json` / `inspect` / `eval` 的输出为结构化结果，缺失字段写 null。
 *
 * 真正的几何校验与四视图导出仍由外部引擎完成；解析失败只降级不猜。
 */

import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

/** 允许的子命令白名单（与技能文档里的调用面一致）。 */
export const SCULTA_SUBCOMMANDS = Object.freeze([
  'spec',
  'eval',
  'inspect',
  'lint',
  'export',
  'render',
  'preview',
  'version',
  'help'
]);

/** 允许的导出格式。 */
export const SCULTA_EXPORT_FORMATS = Object.freeze(['glb', 'step', 'stl', 'obj', '3mf']);

/** 判断脚本/模型路径是否落在工作区内（越界直接拒绝）。 */
export function pathInsideWorkspace(workspaceRoot, target) {
  if (!workspaceRoot || !target) return false;
  try {
    const root = resolve(workspaceRoot);
    const full = isAbsolute(target) ? resolve(target) : resolve(root, target);
    const rel = relative(root, full);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * 构造一次 Sculta 调用计划（不执行）。
 * @returns {{ ok: boolean, reason?: string, command?: string[], cwd?: string, artifacts?: string[] }}
 */
export function planScultaCall(request = {}) {
  const subcommand = String(request.subcommand || '').trim();
  if (!SCULTA_SUBCOMMANDS.includes(subcommand)) {
    return { ok: false, reason: `不支持的子命令：${subcommand || '(空)'}` };
  }
  const workspaceRoot = String(request.workspaceRoot || '');
  if (!workspaceRoot) return { ok: false, reason: '缺少工作区' };

  const args = [subcommand];
  const artifacts = [];

  if (request.script) {
    if (!pathInsideWorkspace(workspaceRoot, request.script)) {
      return { ok: false, reason: '脚本路径越出工作区，已拒绝' };
    }
    args.push(String(request.script));
  }
  if (request.model) {
    if (!pathInsideWorkspace(workspaceRoot, request.model)) {
      return { ok: false, reason: '模型路径越出工作区，已拒绝' };
    }
    args.push(String(request.model));
  }
  if (Array.isArray(request.flags)) {
    for (const flag of request.flags) {
      const text = String(flag || '').trim();
      if (!/^--?[a-z][a-z0-9-]*$/.test(text)) return { ok: false, reason: `非法参数：${text}` };
      args.push(text);
    }
  }
  if (request.format) {
    const format = String(request.format).toLowerCase();
    if (!SCULTA_EXPORT_FORMATS.includes(format)) return { ok: false, reason: `不支持的导出格式：${format}` };
    args.push('--format', format);
    artifacts.push(`model.${format}`);
  }
  if (request.unit) {
    const unit = String(request.unit).toLowerCase();
    if (!['mm', 'cm', 'm', 'in'].includes(unit)) return { ok: false, reason: `不支持的单位：${unit}` };
    args.push('--unit', unit);
  }
  if (request.outputs) {
    for (const output of request.outputs) {
      if (!pathInsideWorkspace(workspaceRoot, output)) {
        return { ok: false, reason: '输出路径越出工作区，已拒绝' };
      }
      args.push('--out', String(output));
      artifacts.push(String(output));
    }
  }

  const command = request.engine === 'local' ? ['sculta', ...args] : ['npx', '-y', 'sculta-3d', ...args];
  return { ok: true, command, cwd: workspaceRoot, artifacts };
}

/** 探测引擎入口：本地可执行文件或 npx 兜底；都没有时明确不可用。 */
export function detectEngine(options = {}) {
  const env = options.env || {};
  const candidates = [];
  const explicit = String(options.localPath || env.SCULTA_PATH || '').trim();
  if (explicit) candidates.push({ kind: 'local', path: explicit });
  if (options.localBinary && existsSync(String(options.localBinary))) {
    candidates.push({ kind: 'local', path: String(options.localBinary) });
  }
  const usable = candidates.filter((item) => existsSync(item.path));
  if (usable.length) {
    return { available: true, kind: 'local', path: usable[0].path, reason: '' };
  }
  if (options.npxAvailable === true) {
    return { available: true, kind: 'npx', path: 'npx -y sculta-3d', reason: '' };
  }
  return {
    available: false,
    kind: 'none',
    path: '',
    reason: '本机没有 sculta 可执行文件，也未确认 npx 可用；3D 建模与校验不可用'
  };
}

/** 解析 `lint --json` 输出：返回错误/警告列表，结构不符时如实降级。 */
export function parseLintOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { ok: false, reason: '空输出', errors: [], warnings: [] };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: '输出不是 JSON', errors: [], warnings: [], raw: text.slice(0, 400) };
  }
  const errors = Array.isArray(data.errors) ? data.errors : [];
  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  return {
    ok: true,
    errors: errors.map((item) => ({ message: String(item && item.message ? item.message : item), line: Number(item && item.line) || null })),
    warnings: warnings.map((item) => ({ message: String(item && item.message ? item.message : item), line: Number(item && item.line) || null })),
    stats: data.stats && typeof data.stats === 'object' ? data.stats : null
  };
}

/** 解析 `inspect` 输出里的几何摘要（水密、体积、包围盒），缺失写 null。 */
export function parseInspectOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { ok: false, reason: '空输出' };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: '输出不是 JSON', raw: text.slice(0, 400) };
  }
  const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
  return {
    ok: true,
    watertight: typeof data.watertight === 'boolean' ? data.watertight : null,
    volume: number(data.volume),
    triangles: number(data.triangles),
    bounds: data.bounds && typeof data.bounds === 'object' ? {
      min: Array.isArray(data.bounds.min) ? data.bounds.min.map(number) : null,
      max: Array.isArray(data.bounds.max) ? data.bounds.max.map(number) : null
    } : null
  };
}

/** 误触发反例：这些请求不该走 3D 引擎。 */
export function isNonModelingRequest(text) {
  const value = String(text || '');
  if (/(骨骼|蒙皮|绑定|雕刻|角色|贴图烘焙|全局光照)/.test(value)) return { modeling: false, reason: '有机角色/渲染类需求，交回专业工具' };
  if (/(three\.js|unity|场景交互|游戏逻辑)/i.test(value)) return { modeling: false, reason: '三维场景交互逻辑，不是参数化零件' };
  if (!/(\.sculta|硬表面|零件|支架|外壳|齿轮|螺纹|装配|建模|导出|glb|step|stl|obj|3mf)/i.test(value)) {
    return { modeling: false, reason: '没有 3D 建模触发词' };
  }
  return { modeling: true, reason: '' };
}
