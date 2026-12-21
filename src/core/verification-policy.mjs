// 验证约定是批准内容。只允许复用同工程内可复现、无外部状态的本地测试，不缓存生产、交互和恢复验收。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, isAbsolute, relative } from 'node:path';
import { requirePlainPath } from './secret-scan.mjs';
import { captureBlueprintSnapshot, captureScopedBlueprintSnapshot } from './blueprint-snapshot.mjs';
import { validCommand } from './blueprint-acceptance.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const fields = new Set(['command','level','isolated','expectedTests','reads','resources','environmentFiles']);
const allSlices = bp => bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
const validList = (items, re) => Array.isArray(items) && items.length <= 64 && new Set(items).size === items.length &&
  items.every(s => typeof s === 'string' && s.length <= 240 && re.test(s) && !s.split('/').some(p => !p || p === '.' || p === '..' || p.endsWith('.')));

export function checkVerificationPolicy(bp) {
  if (bp.verification === undefined) return [];
  const rules = bp.verification;
  if (!Array.isArray(rules) || !rules.length || rules.length > 64) return ['verification 应为 1–64 项验证约定'];
  const allowed = new Set(allSlices(bp).map(s => s.verifyCmd));
  const seen = new Set();
  for (const rule of rules) {
    if (!rule || Object.keys(rule).some(k => !fields.has(k)) || !validCommand(rule.command) || seen.has(rule.command) ||
        !allowed.has(rule.command) || rule.isolated !== true || !['L1','L2','L3','L4'].includes(rule.level) ||
        !Number.isSafeInteger(rule.expectedTests) || rule.expectedTests < 1 ||
        !validList(rule.reads, /^[\p{L}\p{N}_.*\/-]+$/u) || !rule.reads.length ||
        !validList(rule.resources, /^[\p{L}\p{N}_:.\-]+$/u) ||
        !validList(rule.environmentFiles, /^[\p{L}\p{N}_.\/-]+$/u) ||
        rule.environmentFiles.some(f => /(?:^|\/)\.(?:git|ssh|env|tiangong)(?:\.|\/|$)/i.test(f)) ||
        bp.requirements.some(r => r?.command === rule.command && (r.scope !== 'local' || r.kind !== 'test' || r.environment !== 'isolated'))) {
      return ['验证约定须逐一绑定不同的切片命令，声明隔离、级别、预期测试数、完整读范围、独占资源和环境清单；不复用外部验收'];
    }
    seen.add(rule.command);
  }
  return [];
}

// 单条验证规则的独立局部快照指纹：按 rule.reads ∪ 绑定切片写/输入范围 ∪ environmentFiles ∪ 锁文件计算，
// 确保无关领域（如纯前端/文档阶段）改动不会误废已通过的后端隔离回执；缺少 match 时回退全仓快照保持兼容。
export function verificationRuleStamp(bp, rule, roles, { match } = {}) {
  if (!bp?.verification?.length || bp.version !== 3 || !bp.approvalHash || !rule) return '';
  try {
    if (checkVerificationPolicy(bp).length) return '';
    const files = new Set(rule.environmentFiles || []);
    let budget = 4 * 1024 * 1024;
    const dependencies = [];
    for (const f of files) {
      const path = join(bp.workspaceRoot, f);
      const before = requirePlainPath(path);
      if ((budget -= before.size) < 0) return '';
      const content = createHash('sha256').update(readFileSync(path)).digest('hex');
      const after = requirePlainPath(path);
      if (before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs) return '';
      dependencies.push([f, content]);
    }
    const env = Object.keys(process.env).filter(k => !/^(?:ANTIGRAVITY_CONVERSATION_ID|PWD|OLDPWD|SHLVL|_)$/i.test(k)).sort().map(k => [k, process.env[k]]);
    const environment = hash([bp.id, bp.createdAt, bp.workspaceRoot, bp.approvalHash, rule, dependencies,
      roles, process.version, process.arch, process.platform, process.execPath, env]);
    if (typeof match === 'function') {
      const bound = allSlices(bp).filter(s => s.verifyCmd === rule.command);
      const scopes = [...(rule.reads || []), ...bound.flatMap(s => [...(s.writeScopes || []), ...(s.inputs || [])])];
      const tree = captureScopedBlueprintSnapshot(bp.workspaceRoot, { scopes, environment, match });
      return tree.ok ? tree.scopedDigest : '';
    }
    const tree = captureBlueprintSnapshot(bp.workspaceRoot, { environment });
    return tree.ok ? tree.digest : '';
  } catch { return ''; }
}

// 基于单次采集的 per-command 指纹字典聚合阶段验证指纹，避免重复快照与撕裂写窗口。
export function combineVerificationStamps(rules, stampsByCommand) {
  if (!Array.isArray(rules) || rules.length === 0 || !stampsByCommand || typeof stampsByCommand !== 'object') return '';
  if (rules.length === 1) return stampsByCommand[rules[0].command] || '';
  const perRule = [];
  for (const r of rules) {
    const s = stampsByCommand[r.command];
    if (!s) return '';
    perRule.push([r.command, s]);
  }
  return hash(perRule);
}

// 在候选建立、签发和消费时独立重算。未跟踪/暂存/删除、HEAD、锁文件、忽略的环境清单及进程环境都参与；不持久化原值。
export function verificationStamp(bp, roles, { commands = null, match } = {}) {
  if (!bp?.verification?.length || bp.version !== 3 || !bp.approvalHash) return '';
  try {
    if (checkVerificationPolicy(bp).length) return '';
    const activeRules = Array.isArray(commands)
      ? bp.verification.filter(r => commands.includes(r.command))
      : bp.verification;
    if (!activeRules.length) return '';
    const stampsByCommand = {};
    for (const r of activeRules) {
      const s = verificationRuleStamp(bp, r, roles, { match });
      if (!s) return '';
      stampsByCommand[r.command] = s;
    }
    return combineVerificationStamps(activeRules, stampsByCommand);
  } catch { return ''; }
}

export function qualifies(rule, receipt, workspaceRoot) {
  if (!rule) return true;
  return receipt?.tests?.ok === true && receipt.tests.total === rule.expectedTests && receipt.tests.passed === rule.expectedTests &&
    receipt.command === rule.command && receipt.passed === true && !receipt.skipped && !receipt.started &&
    receipt.completedAt >= receipt.at && typeof receipt.cwd === 'string' && isAbsolute(receipt.cwd) && !relative(workspaceRoot, receipt.cwd);
}

export function receiptKey(receipt) {
  return hash([receipt.command, receipt.rootHash, receipt.at, receipt.completedAt, receipt.cwd, receipt.taskId,
    receipt.tests, receipt.reportDigest, receipt.passed, receipt.skipped]);
}

// 后台运行本身不生成任何写权。只有批准的隔离入口、无读写/资源交叉，才建议利用等待时间补位。
export function verificationConflict(bp, pending, item, overlaps) {
  if (!pending?.size) return '';
  for (const cmd of pending) {
    const spec = bp.verification?.find(r => r.command === cmd);
    if (!spec || !spec.isolated) return '后台验证范围未声明，仅继续只读工作';
    const bound = allSlices(bp).filter(s => s.verifyCmd === cmd);
    const scopes = [...spec.reads, ...bound.flatMap(s => [...(s.inputs || []), ...(s.writeScopes || [])])];
    const resources = new Set([...spec.resources, ...bound.flatMap(s => [...(s.resources || []), ...(s.verifyResources || [])])]);
    const itemResources = [...(item.resources || []), ...(item.verifyResources || [])];
    if (cmd === item.verifyCmd || overlaps(scopes, item.writeScopes).length || itemResources.some(key => resources.has(key))) {
      return '后台验证占用同一范围或资源';
    }
  }
  return '';
}
