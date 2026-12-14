/**
 * 天工 DSH 版 I01 跨端传播验收的判定口径（纯函数，零 I/O）。
 *
 * 供 scripts/dsh-cross-host-propagation.mjs（带录制的真实隔离库验收）与
 * test/dsh-cross-host-parity.test.mjs（纯逻辑回归）共用同一份实现：
 * 「修订后新内容必须出现且旧内容必须消失」「停用后不可见」「撤销后重新可见」
 * 「审批后收件箱已处理且记忆库出现对应记忆」等判定都在这里定义一次，
 * 避免脚本与单测各写一套口径后互相漂移。
 *
 * 约定：
 * - 判定函数只接收已采集好的「事实」（送达文本、标题清单、行快照…），不读盘、不连宿主；
 * - 每次判定返回 { ok, expected, actual, reason }，由调用方决定打印 [通过]/[失败] 还是断言；
 * - 判定函数不吞掉「能力不存在」：数据缺失时如实报失败原因，不用默认值凑成通过。
 */

/** 送达文本里出现过的记忆编号（形如 `#12 [project] 标题 — 条件` 或标题前的 `#12`） */
export function memoryIdsInDelivery(text) {
  const found = new Set();
  const source = String(text ?? '');
  const re = /#(\d+)/g;
  let match = re.exec(source);
  while (match) {
    found.add(Number(match[1]));
    match = re.exec(source);
  }
  return found;
}

/**
 * 修订传播判定：新标题出现且旧标题消失，新正文（若给了）出现且旧正文消失。
 * - 送达只带标题与「适用条件」，正文走 memory_get，所以正文按可选项核对；
 * - `expectNewTitle`/`expectOldTitle` 允许传多条，全部满足才算通过。
 */
export function judgeRevision({ text = '', newTitles = [], oldTitles = [], newBody = '', oldBody = '', bodyFields = null } = {}) {
  const source = String(text ?? '');
  const expected = [];
  const actual = [];
  const missNew = listOf(newTitles).filter((title) => !containsText(source, title));
  const keepOld = listOf(oldTitles).filter((title) => containsText(source, title));
  expected.push('修订后的标题出现在送达文本里', '修订前的标题不出现');
  actual.push(missNew.length === 0 ? '新标题已出现' : `新标题缺失：${missNew.join('、')}`);
  actual.push(keepOld.length === 0 ? '旧标题已消失' : `旧标题仍在：${keepOld.join('、')}`);
  const ok = missNew.length === 0 && keepOld.length === 0;
  let reason = '';
  if (missNew.length > 0) reason += `修订后的内容未送达（缺 ${missNew.join('、')}）`;
  if (keepOld.length > 0) reason += `${reason ? '；' : ''}旧内容仍被送达（${keepOld.join('、')}）`;
  const body = judgeBody({ newBody, oldBody, fields: bodyFields });
  if (body.checked) {
    expected.push('修订后的正文出现在送达文本里', '修订前的正文不出现');
    actual.push(body.newVisible ? '新正文已出现' : '新正文缺失', body.oldHidden ? '旧正文已消失' : '旧正文仍在');
    if (!body.ok) {
      ok = false;
      reason += `${reason ? '；' : ''}${body.reason}`;
    }
  }
  return { ok, expected: expected.join('；'), actual: actual.join('；'), reason };
}

/** 正文核对（可跳过）：标题层已经能证明「修订传播」时，正文按需勾选 */
function judgeBody({ newBody = '', oldBody = '', bodyFields = null } = {}) {
  const fields = Array.isArray(bodyFields) ? bodyFields : [];
  const fieldNew = String(newBody ?? '');
  if (!fieldNew && fields.length === 0) return { checked: false, ok: true, reason: '' };
  const texts = fields.length > 0 ? fields : [fieldNew];
  const joined = texts.join('\n');
  const actualVisible = containsText(joined, fieldNew);
  const actualHidden = !oldBody || !containsText(joined, oldBody);
  const ok = actualVisible && actualHidden;
  let reason = '';
  if (!actualVisible) reason += `修订后的正文未送达（${short(fieldNew)}）`;
  if (!actualHidden) reason += `${reason ? '；' : ''}修订前的正文仍被送达（${short(oldBody)}）`;
  return { checked: true, ok, newVisible: actualVisible, oldHidden: actualHidden, reason };
}

/** 停用传播判定：该条编号与标题都不再出现在送达文本里 */
export function judgeDisabled({ text = '', id = 0, title = '' } = {}) {
  const source = String(text ?? '');
  const numericId = Math.trunc(Number(id)) || 0;
  const idVisible = numericId > 0 && memoryIdsInDelivery(source).has(numericId);
  const titleVisible = Boolean(title) && containsText(source, title);
  const ok = !idVisible && !titleVisible;
  return {
    ok,
    expected: `停用后 #${numericId || '?'}「${title || '?'}」不再出现在送达文本里`,
    actual: idVisible || titleVisible
      ? `仍可见：${[idVisible ? `编号 #${numericId}` : '', titleVisible ? `标题「${title}」` : ''].filter(Boolean).join('、')}`
      : '编号与标题都不再出现',
    reason: ok ? '' : `停用未跨端生效（仍可送达：${[idVisible ? `#${numericId}` : '', titleVisible ? title : ''].filter(Boolean).join('、')}）`
  };
}

/** 撤销传播判定：该条编号与标题重新出现在送达文本里（恢复到停用前） */
export function judgeRevived({ text = '', id = 0, title = '', body = '' } = {}) {
  const source = String(text ?? '');
  const numericId = Math.trunc(Number(id)) || 0;
  const idVisible = numericId > 0 && memoryIdsInDelivery(source).has(numericId);
  const titleVisible = Boolean(title) && containsText(source, title);
  const bodyVisible = !body || containsText(source, body);
  const ok = idVisible && titleVisible && bodyVisible;
  const missing = [];
  if (!idVisible) missing.push(`编号 #${numericId || '?'}`);
  if (!titleVisible) missing.push(`标题「${title || '?'}」`);
  if (!bodyVisible) missing.push('恢复后的正文');
  return {
    ok,
    expected: `撤销后 #${numericId || '?'}「${title || '?'}」重新出现在送达文本里`,
    actual: ok ? '编号与标题都重新出现' : `仍缺失：${missing.join('、')}`,
    reason: ok ? '' : `撤销未跨端生效（重新可见失败：${missing.join('、')}）`
  };
}

/**
 * 审批传播判定：收件箱里该提案已变为指定决策（默认 approved），且记忆库出现对应记忆。
 * inboxItem 为 listInboxProposals 的单条；memoryRow 为目标数据目录里按编号读到的行（不存在传 null）。
 */
export function judgeApprovedProposal({ inboxItem = null, decision = 'approved', memoryRow = null, memoryId = 0, title = '' } = {}) {
  const problems = [];
  if (!inboxItem) problems.push('收件箱里找不到该提案');
  else if (inboxItem.status !== String(decision)) problems.push(`收件箱状态仍为 ${inboxItem.status}，未处理为 ${decision}`);
  const numericId = Math.trunc(Number(memoryId || memoryRow?.id || 0)) || 0;
  if (!memoryRow) problems.push(`记忆库没有对应记忆${numericId ? ` #${numericId}` : ''}`);
  else {
    if (numericId > 0 && Number(memoryRow.id) !== numericId) problems.push(`记忆编号不符：期望 #${numericId}，实际 #${memoryRow.id}`);
    if (title && String(memoryRow.title || '') !== title) problems.push(`记忆标题不符：期望「${title}」，实际「${memoryRow.title}」`);
  }
  const ok = problems.length === 0;
  return {
    ok,
    expected: `收件箱该提案为 ${decision}，且记忆库出现对应记忆${numericId ? ` #${numericId}` : ''}`,
    actual: ok
      ? `收件箱 ${inboxItem?.status || decision}，记忆 #${memoryRow?.id ?? numericId}「${memoryRow?.title ?? title}」已存在`
      : problems.join('；'),
    reason: ok ? '' : `审批未跨端生效（${problems.join('；')}）`
  };
}

/** 端到端送达判定：某段文本（模型首轮请求）里必须出现 / 必须不出现哪些片段 */
export function judgeDeliveryText({ text = '', mustInclude = [], mustExclude = [] } = {}) {
  const source = String(text ?? '');
  const missing = listOf(mustInclude).filter((item) => !containsText(source, item));
  const leaked = listOf(mustExclude).filter((item) => containsText(source, item));
  const ok = missing.length === 0 && leaked.length === 0;
  const problems = [];
  if (missing.length > 0) problems.push(`缺少 ${missing.map(short).join('、')}`);
  if (leaked.length > 0) problems.push(`不应出现却出现 ${leaked.map(short).join('、')}`);
  return {
    ok,
    expected: `送达文本包含 ${listOf(mustInclude).map(short).join('、') || '（无）'}；不含 ${listOf(mustExclude).map(short).join('、') || '（无）'}`,
    actual: ok ? `文本长度 ${source.length} 字，符合预期` : problems.join('；'),
    reason: ok ? '' : problems.join('；')
  };
}

/**
 * 精确标题核对：标题清单里必须有 / 必须没有某个字面标题。
 * 「修订前标题」常常是「修订后标题」的前缀（跨端传播验收-修订前 / -修订后），
 * 这时只有精确比对才能证明旧条目真的消失了，子串包含会把旧条目的前缀误判成「仍可见」。
 */
export function judgeExactTitles({ titles = [], mustInclude = [], mustExclude = [] } = {}) {
  const list = (Array.isArray(titles) ? titles : []).map((item) => String(item ?? ''));
  const missing = listOf(mustInclude).filter((title) => !list.includes(title));
  const leftover = listOf(mustExclude).filter((title) => list.includes(title));
  const ok = missing.length === 0 && leftover.length === 0;
  const problems = [];
  if (missing.length > 0) problems.push(`缺少精确标题 ${missing.map((item) => `「${item}」`).join('、')}`);
  if (leftover.length > 0) problems.push(`仍有精确标题 ${leftover.map((item) => `「${item}」`).join('、')}`);
  return {
    ok,
    expected: `标题清单含 ${listOf(mustInclude).map((item) => `「${item}」`).join('、') || '（无）'}，不含 ${listOf(mustExclude).map((item) => `「${item}」`).join('、') || '（无）'}`,
    actual: ok ? `标题清单 ${list.length} 条，符合预期` : `${problems.join('；')}（实际清单：${list.join('、') || '空'}）`,
    reason: ok ? '' : problems.join('；')
  };
}

/**
 * 索引记录必须随共享库变化：同一份常驻索引在另一端改动前后应当不同。
 * 用来证明「送达变化来自按共享库重建」，而不是读取了别处的陈旧缓存。
 */
export function judgeIndexChanged({ before = '', after = '' } = {}) {
  const changed = String(before ?? '') !== String(after ?? '');
  return {
    ok: changed,
    expected: '重建前后的送达索引内容不同',
    actual: changed ? '索引已变化' : '索引内容完全相同（可能是没有真正重建）',
    reason: changed ? '' : '共享库改动后重建出的索引与原索引一致'
  };
}

/** 只读隔离路径断言：目标路径必须落在临时根内，且不等于本机真实目录 */
export function judgePathIsolated({ path = '', root = '', forbidden = [] } = {}) {
  const cleanPath = normalizePath(path);
  const cleanRoot = normalizePath(root);
  const problems = [];
  if (!cleanPath) problems.push('路径为空');
  if (!cleanRoot) problems.push('临时根为空');
  if (cleanPath && cleanRoot && !(cleanPath === cleanRoot || cleanPath.startsWith(cleanRoot + '/'))) {
    problems.push(`路径不在临时根内：${path}`);
  }
  for (const item of Array.isArray(forbidden) ? forbidden : []) {
    if (!item) continue;
    if (normalizePath(item) === cleanPath) problems.push(`命中禁止使用的真实目录：${item}`);
    if (cleanPath && normalizePath(item) && cleanPath.startsWith(normalizePath(item) + '/')) {
      problems.push(`路径位于禁止使用的真实目录之下：${path}`);
    }
  }
  const ok = problems.length === 0;
  return {
    ok,
    expected: `路径落在临时根 ${root} 内，且不在真实天工目录/真实 DSH profile 之下`,
    actual: ok ? `路径隔离成立：${path}` : problems.join('；'),
    reason: ok ? '' : problems.join('；')
  };
}

/**
 * 未安装另一宿主场景的断言：全程只建了 DSH 数据目录。
 * 传实际访问过的目录清单（本进程记录）与是否创建过 AG 数据目录。
 */
export function judgeSingleHostIsolation({ root = '', hostDirs = {}, createdDirs = [], touchedDirs = [], agDataDir = '', absentDirs = [] } = {}) {
  const problems = [];
  const cleanRoot = normalizePath(root);
  for (const [name, dir] of Object.entries(hostDirs || {})) {
    const judged = cleanPathOrEmpty(dir);
    if (!judged) {
      problems.push(`${name} 数据目录为空`);
      continue;
    }
    // 路径可能已经被删除（--clean），此时按记录下来的原值判断。
    if (cleanRoot && !(judged === cleanRoot || judged.startsWith(cleanRoot + '/'))) problems.push(`${name} 数据目录不在临时根内：${dir}`);
  }
  for (const dir of listOf(createdDirs)) {
    const judged = cleanPathOrEmpty(dir);
    if (cleanRoot && judged && !(judged === cleanRoot || judged.startsWith(cleanRoot + '/'))) problems.push(`创建了临时根以外的目录：${dir}`);
  }
  const agKey = normalizePath(agDataDir);
  for (const dir of listOf(touchedDirs)) {
    const judged = cleanPathOrEmpty(dir);
    if (agKey && (judged === agKey || judged.startsWith(agKey + '/'))) problems.push(`访问了未安装宿主的 AG 数据目录：${dir}`);
  }
  for (const dir of listOf(absentDirs)) {
    const judged = cleanPathOrEmpty(dir);
    if (listOf(createdDirs).some((item) => {
      const other = cleanPathOrEmpty(item);
      return other === judged || other.startsWith(judged + '/');
    })) {
      problems.push(`创建了本应不存在的目录：${dir}`);
    }
  }
  const ok = problems.length === 0;
  return {
    ok,
    expected: `只使用 DSH 数据目录，不创建也不访问 AG 数据目录${listOf(absentDirs).length ? `（应不存在：${listOf(absentDirs).join('、')}）` : ''}`,
    actual: ok ? `已建目录 ${listOf(createdDirs).length} 个，未触及 AG 数据目录` : problems.join('；'),
    reason: ok ? '' : problems.join('；')
  };
}

/** 统一文字比较：容忍送达文本里的换行折叠与首尾空白 */
export function containsText(text, needle) {
  const source = String(text ?? '');
  const target = String(needle ?? '');
  if (!target) return false;
  if (source.includes(target)) return true;
  return source.replace(/\s+/g, ' ').includes(target.replace(/\s+/g, ' '));
}

function listOf(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '')).filter(Boolean);
  const single = String(value ?? '');
  return single ? [single] : [];
}

function short(value, limit = 40) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function cleanPathOrEmpty(value) {
  const text = String(value ?? '').trim();
  return text ? normalizePath(text) : '';
}

function normalizePath(value) {
  // 只做分隔符与大小写归一（Windows 路径不区分大小写），不做真实路径解析，避免触碰磁盘。
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
