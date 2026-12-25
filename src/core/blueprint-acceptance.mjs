/** 蓝图只定义要证明什么。候选窗口、执行者和人工身份由宿主取证层核实；这里不运行项目命令、不写状态。 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { parseCheckedJson } from './checked-json.mjs';
import { assertManagedFile, unsafeMemoryPath } from './tiangong-home.mjs';

const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * MAX_REPORT_BYTES;
const RECOVERY_ASSERTIONS = ['restore', 'readback', 'reconcile', 'switch', 'failback'];
const RAW_STATUSES = ['failed', 'blocked', 'missing_sample', 'skipped', 'not_run', 'not_applicable', 'passed'];
const SCOPES = ['local', 'production'];
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isTime = value => Number.isSafeInteger(value) && value > 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [];
const isId = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,95}$/u.test(value) && !unsafeMemoryPath(value);
const isText = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
  value.trim() === value && !/[\x00-\x1f\x7f]/.test(value) && !unsafeMemoryPath(value);
const uniqueIds = values => Array.isArray(values) && values.every(isId) && new Set(values).size === values.length;
const onlyKeys = (value, keys) => isRecord(value) && Object.keys(value).every(key => keys.includes(key));

// 仅在配对的命令回执正文中提取单个独占行。标记不是测试结论，更不接受命令行/蓝图指定的摘要。
export function acceptanceReceiptFields(body) {
  if (typeof body !== 'string') return {};
  const markers = body.match(/^TG-ACCEPTANCE-V1\b[^\r\n]*/gm);
  const match = markers?.length === 1 && /^TG-ACCEPTANCE-V1 ([a-f0-9]{64})$/.exec(markers[0]);
  return match ? { reportDigest: match[1] } : {};
}

function validReportPath(path) {
  return isText(path) && path.length <= 240 && path.endsWith('.json') && path.split('/').every(part =>
    /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*$/u.test(part) && !part.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part));
}

// 切片、回归与报告入口共享查询判定。Git 全局参数（包括 -C）和可执行文件路径不改变命令性质。
export function onlyInspection(command) {
  if (typeof command !== 'string' || !command.trim()) return true;
  return command.split(/\s*&&\s*/).every(part => {
    const text = part.trim().replace(/^&\s*/, '');
    if (/(?:^|\s)(?:test-plan|test-report|test:first|test:profile|--list)(?:\s|$)/i.test(text)) return true;
    const first = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(text);
    if (!first) return true;
    const exe = (first[1] || first[2] || first[3]).split(/[\\/]/).at(-1).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
    const args = text.slice(first[0].length).trim();
    if (/^(?:git|echo|printf|cat|type|write-output|write-host|ls|dir|pwd|get-item|get-content|true|false|exit|cd|set-location|status|preflight)$/.test(exe)) return true;
    if (/^(?:node|python[\d.]*|py)$/.test(exe) && /^(?:(?:-I|-u)\s+)*(?:-e|-c|--eval)(?:\s|=)/i.test(args)) return true;
    return /(?:^|\s)--(?:dry-run|version|help|list-tests|collect-only)(?:\s|=|$)/i.test(args);
  });
}

// 入口按批准原文精确匹配，不把查询、构建、预检、拼命令或打印报告摘要本身当作业务测试。
export function validCommand(command) {
  return isText(command) && !onlyInspection(command) && !/[;&|<>`$]/.test(command) &&
    !/^(?:git|echo|printf|cat|type|write-output|true|false|ls|dir|pwd|status|build|preflight)(?:\.exe)?(?:\s|$)/i.test(command) &&
    !/(?:^|\s)(?:--?(?:dry-run|version|help|list-tests|collect-only|eval|e)|status|preflight|build)(?:\s|$|=)/i.test(command);
}

function validCases(req) {
  if (!list(req.cases).length || !uniqueIds(req.cases.map(c => c?.id))) return false;
  if (!req.cases.every(c => onlyKeys(c, ['id', 'assertions']) && uniqueIds(c.assertions) && c.assertions.length)) return false;
  if (req.kind !== 'recovery') return true;
  const all = new Set(req.cases.flatMap(c => c.assertions));
  return RECOVERY_ASSERTIONS.every(id => all.has(id));
}

function owners(bp) {
  const result = new Map();
  for (const phase of list(bp?.phases)) {
    const waves = list(phase?.stages?.build?.waves);
    const slices = waves.length ? waves.flatMap(w => list(w?.slices)) : list(phase?.slices);
    for (const s of slices) result.set(s?.id, result.has(s?.id) ? null : phase.id);
  }
  return result;
}

// 本阶段内只在同一验收范围建立前置关系。跨阶段依赖仍归蓝图依赖图，不借其它候选的回执。
function orderedRequirements(requirements) {
  const pending = new Map(), children = new Map(), order = [];
  for (const req of requirements) {
    const deps = req.dependsOn ?? [];
    if (!deps.length) order.push(req);
    pending.set(req.id, deps.length);
    for (const id of deps) {
      if (!children.has(id)) children.set(id, []);
      children.get(id).push(req);
    }
  }
  for (const req of order) {
    for (const child of children.get(req.id) ?? []) {
      pending.set(child.id, pending.get(child.id) - 1);
      if (!pending.get(child.id)) order.push(child);
    }
  }
  return order;
}

export function validateAcceptanceRequirements(bp) {
  if (bp?.acceptanceVersion !== 1) return ['缺少受支持的验收版本，历史文字锚点须先映射并重新批准'];
  const { acceptanceCriteria: criteria, requirements } = bp;
  if (!Array.isArray(criteria) || !criteria.every(c => typeof c === 'string' && c.trim()) || !Array.isArray(requirements)) {
    return ['验收锚点和结构化要求须为数组，锚点原文不能为空'];
  }
  const errors = [], covered = new Set(), ids = new Map(), slices = owners(bp);
  const commands = new Map();
  for (const [index, r] of requirements.entries()) {
    if (!isRecord(r) || !isId(r.id) || ids.has(r.id)) {
      errors.push(`验收要求[${index}]缺少稳定编号或编号重复`);
      continue;
    }
    ids.set(r.id, r);
    const error = message => errors.push(`验收要求 ${r.id}：${message}`);
    if (!Number.isInteger(r.criterionIndex) || r.criterionIndex < 0 || r.criterionIndex >= criteria.length || !isText(r.source)) {
      error('须指定有效的锚点索引和来源章节');
    } else covered.add(r.criterionIndex);
    if (!isId(r.phaseId) || !isId(r.sliceId) || slices.get(r.sliceId) !== r.phaseId) error('责任切片不唯一或不属于指定阶段');
    if (!SCOPES.includes(r.scope) || !['test', 'interaction', 'recovery', 'production'].includes(r.kind) ||
        (r.kind === 'production' && r.scope !== 'production') || (r.scope === 'production' ? !isId(r.target) : r.target !== undefined)) {
      error('须明确证据类型、本地或生产范围及生产目标');
    }
    if (!validCommand(r.command) || !isId(r.environment) || !validReportPath(r.reportPath)) error('须指定业务验证入口、环境标识及安全的相对 JSON 报告路径');
    if (!validCases(r)) error('须声明不重复的用例与断言，完整恢复须覆盖恢复、读回、对账、切换与逆向切回');
    if (typeof r.requiresSignoff !== 'boolean') error('须明确是否需要独立人工签认');
    if (r.dependsOn !== undefined && !uniqueIds(r.dependsOn)) error('前置要求须为不重复的编号数组');
    const key = JSON.stringify([r.phaseId, r.command]);
    const binding = JSON.stringify([r.scope, r.target, r.kind, r.environment, r.reportPath]);
    if (commands.has(key) && commands.get(key) !== binding) error('同一入口不能指向不同范围、环境或报告');
    commands.set(key, binding);
  }
  for (let i = 0; i < criteria.length; i++) if (!covered.has(i)) errors.push(`验收锚点[${i}]尚未映射，历史记录待核实`);
  if (errors.length) return errors;
  // 若阶段在 verify.flows 声明了结构化业务流，且本阶段存在本地验收要求，则每条非 N/A 业务流须映射到本阶段本地验收 cases，防声明流于形式
  for (const phase of list(bp?.phases)) {
    const flows = list(phase?.stages?.verify?.flows).filter((f) => isRecord(f) && isId(f.id) && !/^n\/a\b/i.test(String(f.note || '').trim()));
    if (!flows.length) continue;
    const phaseLocalReqs = requirements.filter((r) => r.phaseId === phase.id && r.scope === 'local');
    if (!phaseLocalReqs.length) continue;
    const caseById = new Map();
    for (const r of phaseLocalReqs) {
      for (const c of list(r.cases)) {
        if (isId(c?.id)) caseById.set(c.id, c);
      }
    }
    for (const flow of flows) {
      const mappedCase = caseById.get(flow.id);
      if (!mappedCase) {
        errors.push(`阶段 ${phase.id} 的 verify.flows 业务流 ${flow.id} 尚未映射到本阶段本地验收要求的 cases 中`);
        continue;
      }
      if (flow.kind === 'mutation' && flow.persistCheck) {
        const hasPersistAssertion = list(mappedCase.assertions).some((a) => /persist|reload|readback|relogin|echo|刷新|回显|持久/i.test(String(a)));
        if (!hasPersistAssertion) {
          errors.push(`阶段 ${phase.id} 的写入业务流 ${flow.id} 开启了 persistCheck，对应验收用例须包含持久化/刷新回显断言（如 persist / readback / reload）`);
        }
      }
    }
  }
  if (errors.length) return errors;
  for (const r of requirements) {
    if (list(r.dependsOn).some(id => ids.get(id)?.phaseId !== r.phaseId || ids.get(id)?.scope !== r.scope)) {
      errors.push(`验收要求 ${r.id}：前置要求不存在或不在同阶段、同范围`);
    }
  }
  if (!errors.length && orderedRequirements(requirements).length !== requirements.length) errors.push('验收要求存在循环依赖');
  return errors;
}

// 与蓝图快照共用逐段路径/链接检查；只读固定长度，打开前后复核文件身份与纳秒时间戳。
function readReport(root, path, budget) {
  const file = join(root, path);
  const before = assertManagedFile(root, file, { bigint: true });
  const size = Number(before?.size);
  if (!size || size > MAX_REPORT_BYTES || size > budget.bytes) return null;
  budget.bytes -= size;
  const same = st => ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(k => st?.[k] === before[k]);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(fstatSync(fd, { bigint: true }))) return null;
    const bytes = Buffer.alloc(size);
    for (let pos = 0; pos < size;) {
      const count = readSync(fd, bytes, pos, size - pos, null);
      if (!count) return null;
      pos += count;
    }
    if (!same(fstatSync(fd, { bigint: true })) || !same(assertManagedFile(root, file, { bigint: true }))) return null;
    const digest = createHash('sha256').update(bytes).digest('hex');
    return { digest, data: parseCheckedJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
  } finally {
    closeSync(fd);
  }
}

// 附加信息仍随整份原文做摘要和凭据检查，不展开到验收事实或诊断中。
const REPORT_KEYS = ['version', 'scope', 'kind', 'target', 'environment', 'startedAt', 'completedAt', 'cases', 'recovery', 'interaction', 'flows', 'summary'];
const CASE_KEYS = ['id', 'status', 'disposition', 'assertions'];
const ASSERTION_KEYS = ['id', 'status', 'detail'];
const FLOW_RESULT_KEYS = ['id', 'role', 'kind', 'status', 'persistVerified'];
const FLOW_KINDS = ['read', 'mutation', 'negative'];

function fieldIssue(value, keys, path) {
  if (!isRecord(value)) return `${path} 须为对象`;
  const key = Object.keys(value).find(k => !keys.includes(k));
  if (key === undefined) return '';
  // 仅定位常规字段名，禁止把任意键、报告值或日志拼入错误信息。
  const suffix = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(key) ? `.${key}` : ' 中的额外字段';
  return `${path}${suffix} 不支持；允许字段：${keys.join('、')}`;
}

function reportIssue(report, req, receipt, expectedFlows = []) {
  const issue = fieldIssue(report, REPORT_KEYS, '报告');
  if (issue) return issue;
  if (report.version !== 1) return '报告.version 须为数字 1';
  for (const key of ['kind', 'scope', 'target', 'environment']) {
    if (report[key] !== req[key]) return `报告.${key} 与批准要求不一致`;
  }
  // 秒级宿主终态可能早于同秒报告的毫秒时间，不放宽授权窗口和其它时间边界。
  const upper = receipt.completedAt + (receipt.completedAt % 1000 === 0 ? 999 : 0);
  if (!isTime(report.startedAt) || report.startedAt < receipt.at) return '报告.startedAt 须为不早于命令发起的 Unix 毫秒时间';
  if (!isTime(report.completedAt) || report.completedAt < report.startedAt || report.completedAt > upper) {
    return '报告.completedAt 须为开始时间至命令终态之间的 Unix 毫秒时间';
  }
  if (req.kind === 'recovery') {
    const r = report.recovery;
    if (![r?.sourceId, r?.targetId, r?.backupId, r?.watermark].every(isId)) return '报告.recovery 的来源、目标、备份或水位编号缺失或无效';
    if (r.sourceId.toLowerCase() === r.targetId.toLowerCase() || (req.target && r.targetId !== req.target)) {
      return '报告.recovery.targetId 须独立于来源并匹配批准目标';
    }
  }
  if (req.kind === 'interaction') {
    const i = report.interaction;
    if (![i?.role, i?.entry, i?.action, i?.request].every(isId)) return '报告.interaction 的角色、入口、操作或请求编号缺失或无效';
  }
  if (report.flows !== undefined) {
    if (!Array.isArray(report.flows) || !report.flows.length) return '报告.flows 须为非空数组';
    if (!uniqueIds(report.flows.map(f => f?.id))) return '报告.flows 的 id 缺失、无效或重复';
    for (const [index, f] of report.flows.entries()) {
      const path = `报告.flows[${index}]`;
      const flowIssue = fieldIssue(f, FLOW_RESULT_KEYS, path);
      if (flowIssue) return flowIssue;
      if (!isId(f.role)) return `${path}.role 缺失或无效`;
      if (!FLOW_KINDS.includes(f.kind)) return `${path}.kind 缺失或无效`;
      if (!RAW_STATUSES.includes(f.status)) return `${path}.status 缺失或无效`;
      if (f.persistVerified !== undefined && typeof f.persistVerified !== 'boolean') return `${path}.persistVerified 须为布尔值`;
      if (f.kind === 'mutation' && f.status === 'passed' && f.persistVerified === false) {
        return `${path} 为通过状态的写入流但 persistVerified=false，未通过持久化回显核验`;
      }
    }
  }
  if (Array.isArray(expectedFlows) && expectedFlows.length > 0) {
    if (!Array.isArray(report.flows) || !report.flows.length) {
      return '阶段已声明 verify.flows，报告须包含对应的结构化 flows 实测明细';
    }
    const flowById = new Map(report.flows.map((f) => [f.id, f]));
    for (const expected of expectedFlows) {
      const actual = flowById.get(expected.id);
      if (!actual) return `报告.flows 缺少已声明业务流 ${expected.id}`;
      if (actual.kind !== expected.kind) return `报告.flows[${expected.id}].kind 与蓝图声明不一致`;
      if (expected.kind === 'mutation' && expected.persistCheck && actual.status === 'passed' && actual.persistVerified !== true) {
        return `报告.flows[${expected.id}] 开启了 persistCheck，通过态须显式标注 persistVerified=true`;
      }
    }
  }
  if (!list(report.cases).length) return '报告.cases 须为非空数组';
  if (!uniqueIds(report.cases.map(c => c?.id))) return '报告.cases 的 id 缺失、无效或重复';
  for (const [index, c] of report.cases.entries()) {
    const path = `报告.cases[${index}]`;
    const caseIssue = fieldIssue(c, CASE_KEYS, path);
    if (caseIssue) return caseIssue;
    if (!RAW_STATUSES.includes(c.status)) return `${path}.status 缺失或无效`;
    if (c.disposition !== undefined && (c.status === 'passed' || !['missing_sample', 'blocked'].includes(c.disposition))) {
      return `${path}.disposition 不适用于该状态或取值无效`;
    }
    if (!Array.isArray(c.assertions)) return `${path}.assertions 须为数组`;
    if (!uniqueIds(c.assertions.map(a => a?.id))) return `${path}.assertions 的 id 缺失、无效或重复`;
    for (const [j, a] of c.assertions.entries()) {
      const assertionPath = `${path}.assertions[${j}]`;
      const assertionIssue = fieldIssue(a, ASSERTION_KEYS, assertionPath);
      if (assertionIssue) return assertionIssue;
      if (!RAW_STATUSES.includes(a.status)) return `${assertionPath}.status 缺失或无效`;
    }
  }
  return '';
}

const worst = statuses => RAW_STATUSES.find(s => statuses.includes(s)) ?? 'unverified';

// 索引只保留批准的用例编号和结果枚举，不把项目报告、日志、身份或凭据带入执行板。
function caseSummary(spec, rows) {
  const row = rows.get(spec.id);
  const actual = new Map(list(row?.assertions).map(a => [a.id, a.status]));
  const assertions = spec.assertions.map(id => ({ id, status: actual.get(id) ?? 'not_run' }));
  const rawStatus = row?.status ?? 'not_run';
  const status = worst([rawStatus, ...actual.values(), ...assertions.map(a => a.status)]);
  return { id: spec.id, rawStatus, status, disposition: row?.disposition ?? '', assertions };
}

function authorized(req, ctx, receipt) {
  return list(ctx.authorizations).some(a => a?.requirementId === req.id && a.target === req.target &&
    a.candidateDigest === ctx.candidateDigest && [a.authorizedAt, a.startsAt, a.endsAt].every(isTime) &&
    a.authorizedAt <= receipt.at && a.startsAt <= receipt.at && receipt.completedAt <= a.endsAt);
}

function signed(req, ctx, receipt) {
  const authors = list(ctx.authorIds);
  return authors.length && authors.every(isDigest) && list(ctx.signoffs).some(s => s?.requirementId === req.id &&
    s.candidateDigest === ctx.candidateDigest && s.reportDigest === receipt.reportDigest && isDigest(s.signerId) &&
    !authors.includes(s.signerId) && isTime(s.at) && s.at > receipt.completedAt);
}

function evaluateOne(req, ctx, reports, budget, bp = null) {
  const { workspaceRoot, candidateDigest } = ctx;
  const item = { id: req.id, criterionIndex: req.criterionIndex, phaseId: req.phaseId, sliceId: req.sliceId, scope: req.scope,
    status: 'unverified', rawStatus: 'unverified', disposition: '', evidence: null };
  if (!isDigest(candidateDigest) || typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)) return item;
  const matches = list(ctx.receipts).filter(r => r?.name === 'run_command' && r.command === req.command);
  if (!matches.length) return { ...item, status: 'not_run', rawStatus: 'not_run' };
  if (matches.some(r => !isTime(r.at))) return item;
  // 较早启动的后台任务即使较晚返回也不能盖掉后来的失败；同一时刻多个终态不可唯一归属。
  const lastAt = matches.reduce((at, r) => Math.max(at, r.at), 0);
  const latest = matches.filter(r => r.at === lastAt);
  const terminal = latest.filter(r => r.started !== true);
  if (terminal.length !== 1 || latest.length > 2) return item;
  const receipt = terminal[0];
  if ((latest.length === 2 && !receipt.taskId) || !isTime(receipt.completedAt) || receipt.completedAt < receipt.at) return item;
  if (typeof receipt.cwd !== 'string' || !isAbsolute(receipt.cwd) || relative(workspaceRoot, receipt.cwd)) {
    return { ...item, reason: '工作目录须显式指定为工作区绝对根目录；无 Cwd 时用 fast_run_checks 的 cwd 和 full 输出' };
  }
  if (!isDigest(receipt.reportDigest)) {
    if (receipt.skipped === true) item.status = item.rawStatus = 'skipped';
    else if (receipt.passed === false) item.status = item.rawStatus = 'failed';
    else item.reason = '对应命令的完整输出缺少唯一有效的 TG-ACCEPTANCE-V1 报告摘要';
    return item;
  }
  if (req.scope === 'production' && !authorized(req, ctx, receipt)) return { ...item, status: 'unauthorized' };
  if (!reports.has(req.reportPath)) {
    try { reports.set(req.reportPath, readReport(workspaceRoot, req.reportPath, budget)); }
    catch (error) {
      const reason = error.code === 'SECRET_DETECTED' ? '报告含疑似凭据或凭据检查失败' : '报告读取失败，请核对文件路径、UTF-8 编码、JSON 格式、重复键和数值精度';
      reports.set(req.reportPath, { reason });
    }
  }
  const report = reports.get(req.reportPath);
  if (!report) return { ...item, reason: '报告为空、超出读取限制或读取期间文件发生变化' };
  if (report.reason) return { ...item, reason: report.reason };
  if (report.digest !== receipt.reportDigest) return { ...item, status: 'stale' };
  const phaseObj = list(bp?.phases).find(p => p?.id === req.phaseId);
  const reqCaseIds = new Set(list(req.cases).map(c => c?.id));
  const expectedFlows = req.scope === 'local'
    ? list(phaseObj?.stages?.verify?.flows).filter(f => isRecord(f) && isId(f.id) && !/^n\/a\b/i.test(String(f.note || '').trim()) && reqCaseIds.has(f.id))
    : [];
  const reason = reportIssue(report.data, req, receipt, expectedFlows);
  if (reason) return { ...item, reason };
  const { startedAt, completedAt } = report.data;
  // 秒级终态的精度补偿不能允许提前签认、越过授权窗口。
  const execution = { ...receipt, completedAt: Math.max(completedAt, receipt.completedAt) };
  if (req.scope === 'production' && !authorized(req, ctx, execution)) return { ...item, status: 'unauthorized' };
  const rows = new Map(report.data.cases.map(c => [c.id, c]));
  const cases = req.cases.map(spec => caseSummary(spec, rows));
  const flowStatuses = Array.isArray(report.data.flows) ? report.data.flows.map(f => f.status) : [];
  item.evidence = { reportPath: req.reportPath, reportDigest: report.digest, candidateDigest, startedAt, completedAt, cases };
  item.rawStatus = worst([...cases.map(c => c.rawStatus), ...flowStatuses]);
  item.disposition = cases.find(c => c.disposition)?.disposition ?? '';
  item.status = worst([...cases.map(c => c.status), ...flowStatuses]);
  if (item.status === 'passed') {
    if (receipt.skipped) item.status = 'skipped';
    else if (receipt.passed !== true) item.status = 'failed';
    else if (req.requiresSignoff && !signed(req, ctx, execution)) item.status = 'pending_signoff';
  }
  return item;
}

const GAP = {
  not_run: '未运行或缺少指定用例、断言', failed: '执行或断言失败', skipped: '跳过', missing_sample: '缺样本',
  blocked: '前置条件或外部环境阻塞', not_applicable: '未批准排除', pending_signoff: '待独立人工签认',
  unauthorized: '没有覆盖目标、候选和执行窗口的生产授权', stale: '报告已变化', unverified: '回执或报告待核实'
};

/** receipts 必须来自已核实的当前候选，包含重试失败、未终态等负向事实。签认和授权不可由项目报告提供。 */
export function evaluateAcceptanceRequirements(bp, options = {}) {
  const gaps = validateAcceptanceRequirements(bp);
  const { phaseId, sliceId, onlySliceIds = null, scope = 'local' } = options;
  if (!SCOPES.includes(scope) || (phaseId && !list(bp?.phases).some(p => p?.id === phaseId)) ||
      (sliceId && (!owners(bp).get(sliceId) || (phaseId && owners(bp).get(sliceId) !== phaseId)))) gaps.push('验收范围或责任阶段、切片无效');
  if (gaps.length) return { ok: false, items: [], gaps };
  const sliceFilterSet = onlySliceIds
    ? new Set(onlySliceIds instanceof Set ? [...onlySliceIds] : Array.isArray(onlySliceIds) ? onlySliceIds : [])
    : null;
  const order = orderedRequirements(bp.requirements.filter(r => r.scope === scope && (!phaseId || r.phaseId === phaseId)));
  const selected = new Set(order.filter(r => {
    if (sliceId && r.sliceId !== sliceId) return false;
    if (sliceFilterSet && r.sliceId && !sliceFilterSet.has(r.sliceId)) return false;
    return true;
  }).map(r => r.id));
  for (let i = order.length - 1; i >= 0; i--) {
    if (selected.has(order[i].id)) for (const id of list(order[i].dependsOn)) selected.add(id);
  }
  if (!selected.size && scope === 'production') gaps.push('未定义该范围的生产验收要求');
  const results = new Map(), reports = new Map(), budget = { bytes: MAX_TOTAL_BYTES };
  for (const req of order) {
    if (!selected.has(req.id)) continue;
    const item = evaluateOne(req, options, reports, budget, bp);
    if (item.status === 'passed' && list(req.dependsOn).some(id => {
      const dep = results.get(id);
      return dep?.status !== 'passed' || dep.evidence.completedAt > item.evidence.startedAt;
    })) item.status = 'blocked';
    results.set(req.id, item);
    if (item.status !== 'passed') gaps.push(`验收要求 ${req.id}：${item.reason || GAP[item.status]}${item.disposition ? `（处置：${GAP[item.disposition]}）` : ''}`);
  }
  return { ok: !gaps.length, items: [...results.values()], gaps };
}
