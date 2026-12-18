// 仓外临时脚本是操作载体，不是业务写入证明。只识别能静态列出访问范围的形式，不执行脚本。
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

const scratch = new WeakMap();
const same = (a, b) => isAbsolute(b) && relative(a, b) === '';
const inside = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
};

function temporary(root, path) {
  return typeof path === 'string' && isAbsolute(path) && !inside(root, path) &&
    same(tmpdir(), dirname(path)) && /^[\p{L}\p{N}_. -]+$/u.test(basename(path)) && !/[\\/]\.\.[\\/]/.test(path);
}

// 只接受直接创建的文件和单一解释器。仓内同名文件、路径缺失、别名与没有清理回执的写入不豁免。
export function trackScratch(receipt, args, root, body, complete) {
  if (!complete || !root || receipt.path || receipt.name !== 'write_file' || !receipt.passed || body !== 'Created file.') return;
  const path = args.Path;
  if (!temporary(root, path) || !/\.py$/i.test(path) || typeof args.Content !== 'string' || args.Content.length > 65536) return;
  scratch.set(receipt, { path, source: args.Content, root });
}

// 限定读文件审计或对固定文件清单逐项写入。输出目标只用于查越界，绝不替代原有编辑、移动及 Git 快照证据。
function scriptTargets(root, source) {
  const code = source.replaceAll('\r\n', '\n');
  if (/\b(?:exec|eval|compileall|__\w+|getattr|setattr|globals|locals|subprocess|shutil|pathlib|from|class|def|lambda)\b|\\\n/.test(code)) return null;
  const paths = [];
  const list = /^([A-Za-z_]\w*)[ \t]*=[ \t]*\[\s*((?:r?["'][\p{L}\p{N}_. :/\\-]+["']\s*,\s*)*r?["'][\p{L}\p{N}_. :/\\-]+["']\s*,?)\s*\]/mu.exec(code);
  const folder = /^(\w+)\s*=\s*r?["']([\p{L}\p{N}_. :/\\-]+)["']\s*$/mu.exec(code);
  let writing = false, loop = false;
  for (const raw of code.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^(?:import|from)\b/.test(line) && !/^import (?:os|re)$/.test(line)) return null;
    if (/^for path in \w+:$/.test(line)) loop = line === `for path in ${list?.[1]}:`;
    if (/\bpath\s*=(?!=)/.test(line)) return null;
    if (/\bopen\b/.test(line)) {
      if (!/^with open\(path,\s*["'](?:rb?|wb?)["']\) as f:$/.test(line)) return null;
      if (/["']wb?["']/.test(line)) {
        if (!loop || !list) return null;
        writing = true;
      }
      continue;
    }
    // 不根据扩展名猜任意脚本的副作用。只接受文件扫描、文本变换和打印使用的调用。
    const expr = line.replace(/r?"(?:\\.|[^"\\])*"|r?'(?:\\.|[^'\\])*'/g, '');
    if (expr.includes(';') || /\bos\.(?!walk\b|path\.(?:join|relpath|basename)\b)/.test(expr)) return null;
    for (const [, fn] of expr.matchAll(/([\w.]+)\s*\(/g)) {
      if (!/^(?:print|len|sorted|enumerate|range|str|int|any|all|os\.walk|os\.path\.(?:join|basename|relpath)|re\.(?:compile|findall|finditer|search|match|subn?)|f\.(?:read|write)|\w*\.(?:startswith|endswith|encode|decode|append|strip|splitlines|search|finditer|group|start|end|count|replace|subn?))$/.test(fn)) return null;
    }
  }
  if (list) {
    for (const [, path] of list[2].matchAll(/r?["']([^"']+)["']/g)) {
      if (!isAbsolute(path) || !inside(root, path) || /(?:^|[\\/])(?:\.\.|\.git)(?:[\\/]|$)/i.test(path)) return null;
      paths.push(relative(root, path).replaceAll('\\', '/'));
    }
    // 固定文件列表只能有一次定义和一次迭代；不能在调用前后改写或扩展。
    if (!paths.length || code.match(new RegExp(`\\b${list[1]}\\b`, 'g'))?.length !== 2) return null;
  } else if (!folder || !isAbsolute(folder[2]) || !inside(root, folder[2]) || !code.includes(`os.walk(${folder[1]})`)) return null;
  return writing ? paths : [];
}

export function scratchTargets(receipts, created) {
  const meta = scratch.get(created);
  if (!meta) return null;
  const { path, root, source } = meta;
  const later = receipts.slice(receipts.indexOf(created) + 1).filter(r => r.name === 'run_command' && r.command);
  const key = text => text.replaceAll('\\', '/').toLowerCase();
  const mentions = r => key(r.command).includes(key(path));
  const run = later.find(mentions);
  if (!run?.passed || run.at < created.completedAt) return null;
  const call = /^(?:\$env:PYTHONIOENCODING=['"]utf-8['"];\s*)?(?:python(?:3|\.exe)?|py)(?: -I)?\s+"([^"]+)"(?:\s*>\s*"([^"]+)")?$/i.exec(run.command);
  if (!call || !same(path, call[1]) || (call[2] && (!temporary(root, call[2]) || !/\.txt$/i.test(call[2])))) return null;
  const rest = later.slice(later.indexOf(run) + 1).filter(mentions);
  if (rest.length !== 1 || !rest[0].passed || rest[0].at < run.completedAt) return null;
  const files = rest[0].command.split(/;\s*/).map(l => /^Remove-Item -LiteralPath "([^"]+)"(?: -Force)?$/i.exec(l)?.[1]);
  const owned = [path, call[2]].filter(Boolean);
  if (files.length !== owned.length || !owned.every(f => files.some(v => v && same(f, v)))) return null;
  return scriptTargets(resolve(root), source);
}
