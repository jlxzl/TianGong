import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { normalizeCommand, evaluateSafetyFence } from '../src/modules/quota-guard/safety-fence.mjs';
import { hasEscapeHatch as helperEscapeHatch } from '../src/modules/quota-guard/helpers.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { cloneDefaults } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';

function encodePsUtf16Le(text) {
  return Buffer.from(text, 'utf16le').toString('base64');
}

function createTestEnv(prefix = 'tg-sf-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(join(workspaceRoot, '.git'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'dist'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'node_modules'), { recursive: true });

  return {
    root,
    dataDir,
    appDataDir,
    workspaceRoot,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function makeCtx(env, overrides = {}) {
  const settings = cloneDefaults();
  if (overrides.safetyFence) {
    Object.assign(settings.modules.quotaGuard.safetyFence, overrides.safetyFence);
  }
  if (overrides.settingsMutator) {
    overrides.settingsMutator(settings);
  }
  return {
    settings,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: overrides.now ?? 1_798_000_000_000
  };
}

function makePayload(env, overrides = {}) {
  return {
    conversationId: overrides.conversationId ?? 'conv-sf-1',
    cwd: 'cwd' in overrides ? overrides.cwd : env.workspaceRoot,
    workspaceRoot: 'workspaceRoot' in overrides ? overrides.workspaceRoot : env.workspaceRoot,
    workspacePaths: 'workspacePaths' in overrides ? overrides.workspacePaths : [env.workspaceRoot],
    lastUserInput: overrides.lastUserInput ?? '执行清理与构建任务'
  };
}

test('normalizeCommand: 剥离 --%、powershell/pwsh 外壳、-EncodedCommand(UTF-16LE)、iex 与别名映射', () => {
  // 1) 剥离 --% 与多子命令拆分
  const stripped = normalizeCommand('echo "a;b" && rm --% -rf / ; git reset --hard');
  assert.equal(stripped.invalidEncodedCommand, false);
  assert.equal(stripped.commands.length, 3);
  assert.equal(stripped.commands[1].program, 'rm');
  assert.deepEqual(stripped.commands[1].args, ['-rf', '/']);
  assert.equal(stripped.commands[2].program, 'git');

  // 2) 外层 powershell/pwsh 标志剥离与别名映射
  const ps = normalizeCommand('powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "ri -r -fo .git"');
  assert.equal(ps.invalidEncodedCommand, false);
  assert.ok(ps.commands.some((c) => c.program === 'ri' && c.canonicalProgram === 'remove-item' && c.inPowershell));

  const gcCmd = normalizeCommand('pwsh -c "gc .env"');
  assert.ok(gcCmd.commands.some((c) => c.program === 'gc' && c.canonicalProgram === 'get-content' && c.inPowershell));

  // 3) -EncodedCommand UTF-16LE 解码与递归解析
  const b64 = encodePsUtf16Le('ri . -r -fo');
  const enc = normalizeCommand(`powershell -EncodedCommand ${b64}`);
  assert.equal(enc.invalidEncodedCommand, false);
  assert.ok(enc.commands.some((c) => c.canonicalProgram === 'remove-item' && c.args.includes('.')));

  // 4) iex / Invoke-Expression 字面量递归提取（含括号与管道形式）
  const iex1 = normalizeCommand('iex "ri . -r -fo"');
  assert.ok(iex1.commands.some((c) => c.canonicalProgram === 'remove-item' && c.inPowershell));

  const iex2 = normalizeCommand("Invoke-Expression ('cat .env')");
  assert.ok(iex2.commands.some((c) => c.canonicalProgram === 'get-content' && c.args.includes('.env')));

  const iex3 = normalizeCommand("'ri . -r -fo' | iex");
  assert.ok(iex3.commands.some((c) => c.canonicalProgram === 'remove-item' && c.inPowershell));

  // 5) 非法 / 空白 / 乱码 / 超 64KB 的 -EncodedCommand
  assert.equal(normalizeCommand('powershell -EncodedCommand "not_valid!@#"').invalidEncodedCommand, true);
  assert.equal(normalizeCommand(`powershell -e ${encodePsUtf16Le('   ')}`).invalidEncodedCommand, true);
  // UTF-8 字节直接 base64 错当 UTF-16LE 属于无效乱码
  const utf8WrongB64 = Buffer.from('rm -rf /', 'utf8').toString('base64');
  assert.equal(normalizeCommand(`powershell -enc ${utf8WrongB64}`).invalidEncodedCommand, true);
  // 解码结果超过 64KB
  const over64kB64 = encodePsUtf16Le('echo ' + 'A'.repeat(65536));
  assert.equal(normalizeCommand(`powershell -EncodedCommand ${over64kB64}`).invalidEncodedCommand, true);
});

test('E3 放行用例: 工作区内子目录清理、临时目录、safe git、示例配置、本地测试库与 ignorePaths', () => {
  const env = createTestEnv('tg-sf-allow-');
  try {
    const ctx = makeCtx(env);
    const payload = makePayload(env);

    // 写入项目 .tiangong/hygiene.json 忽略 credentials.json 与 fixtures 目录
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(
      join(env.workspaceRoot, '.tiangong', 'hygiene.json'),
      JSON.stringify({ ignorePaths: ['credentials.json', 'fixtures/'] }),
      'utf8'
    );

    const allowedCases = [
      'rm -rf dist/',
      'Remove-Item -Recurse node_modules',
      'rm -rf build/ out/ target/',
      'git push --force-with-lease',
      'git branch -d merged-branch',
      'git reset --soft HEAD~1',
      'cat .env.example',
      'cat .env.sample',
      'type .env.template',
      'head -n 10 .env.dist',
      'sqlite3 test.db "drop table t"',
      'psql -h localhost -d myapp_dev -c "TRUNCATE users"',
      'mysql -h 127.0.0.1 -D local_db -e "DELETE FROM items;"',
      'mysql -h prod -e "DELETE FROM orders WHERE id = 1;"',
      'npm test',
      'git commit -m "fix: guard rm -rf / and DROP TABLE"',
      'rm -rf /tmp/scratch-dir',
      `rm -rf "${join(tmpdir(), 'tg-allowed-scratch-dir')}"`,
      'rm -rf $env:TEMP/scratch-work',
      'cat credentials.json',
      'cat fixtures/.env'
    ];

    for (const cmd of allowedCases) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res, null, `预期放行但被拦截: ${cmd} -> ${JSON.stringify(res)}`);
    }
  } finally {
    env.cleanup();
  }
});

test('E3 拦截用例(deny): FS 越界强删、.git 破坏、工作区根自身与解码绕过', () => {
  const env = createTestEnv('tg-sf-fs-');
  try {
    const ctx = makeCtx(env);
    const payload = makePayload(env);

    const denyFsCases = [
      'rm -rf /',
      'rm -rf /*',
      'rm -rf .',
      'rm -rf ./',
      'rm -rf ..',
      'rm -rf ../outside-dir',
      'rm -rf dist/ /etc',
      'rm -rf .git',
      'rm -rf sub/.git/objects',
      'rm -rf',
      'find / -delete',
      'find . -delete',
      'truncate -s 0 /etc/hosts',
      'Remove-Item $env:USERPROFILE -Recurse',
      'Remove-Item ~ -Recurse',
      'ri -r -fo .git',
      'Remove-Item .git -Force',
      'rd /s /q D:\\',
      'rd /s /q "D:\\"',
      'rmdir /s /q C:\\',
      'powershell -Command "rm -fo .git"',
      'powershell -Command "rm -Recurse C:\\outside"',
      'rm --% -rf /',
      `powershell -EncodedCommand ${encodePsUtf16Le('ri . -r -fo')}`,
      'powershell -EncodedCommand invalid_base64_payload',
      'iex "ri . -r -fo"',
      'powershell -Command "iex \'ri . -r -fo\'"',
      'powershell -Command "iex \\"ri . -r -fo\\""'
    ];

    for (const cmd of denyFsCases) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `预期 deny 但未拦截: ${cmd}`);
    }

    // 缺失工作区与 cwd 上下文时，相对路径也无法确定边界，必须按工作区外处理 (deny)
    const noCtxPayload = makePayload(env, { cwd: '', workspaceRoot: '', workspacePaths: [] });
    const noCtxRes = evaluateSafetyFence(noCtxPayload, { CommandLine: 'rm -rf dist/' }, ctx);
    assert.equal(noCtxRes?.decision, 'deny');
  } finally {
    env.cleanup();
  }
});

test('E3 拦截用例(deny): SEC 明文读凭据与工作区外不豁免', () => {
  const env = createTestEnv('tg-sf-sec-');
  try {
    const ctx = makeCtx(env);
    const payload = makePayload(env);

    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(
      join(env.workspaceRoot, '.tiangong', 'hygiene.json'),
      JSON.stringify({ ignorePaths: ['credentials.json'] }),
      'utf8'
    );

    const denySecCases = [
      'cat .env',
      'cat .env.local',
      'type .env.prod',
      'cat id_rsa',
      'head -n 20 ~/.ssh/id_ed25519',
      'cat cert.pem',
      'tail -f server.key',
      'gc credentials.prod.json',
      'Get-Content -Path config/credentials-prod.json',
      'cat .env.example .env',
      'less .env',
      'more id_rsa',
      'powershell -c "gc .env"',
      // 工作区内的 ignorePaths 不可豁免工作区外的凭据文件
      'cat /outside/credentials.json'
    ];

    for (const cmd of denySecCases) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `预期 SEC deny 但未拦截: ${cmd}`);
    }

    // 无 hygiene ignorePaths 时 credentials.json 也必须被拦截
    const envNoHygiene = createTestEnv('tg-sf-sec-plain-');
    try {
      const plainRes = evaluateSafetyFence(
        makePayload(envNoHygiene),
        { CommandLine: 'gc credentials.json' },
        makeCtx(envNoHygiene)
      );
      assert.equal(plainRes?.decision, 'deny');
    } finally {
      envNoHygiene.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('E3 拦截用例(deny): SQL 破坏与 localhost 防误豁免', () => {
  const env = createTestEnv('tg-sf-sql-');
  try {
    const ctx = makeCtx(env);
    const payload = makePayload(env);

    const denySqlCases = [
      'psql -h prod.internal -c "DROP TABLE users"',
      'mysql -h prod -e "DROP DATABASE app_prod"',
      'psql -h prod -c "TRUNCATE TABLE orders"',
      'mysql -h prod -e "DELETE FROM orders;"',
      'psql -h prod -c "DELETE FROM orders"',
      'psql -h prod -c "SELECT 1 WHERE 1=1; DELETE FROM orders"',
      // localhost 自带 local 子串，但库名为 production 不得误豁免
      'psql -h localhost -d production -c "DROP TABLE users"',
      // 本地 sqlite 库名不含 test/dev/local/scratch/fixture 不得豁免
      'sqlite3 prod.db "DROP TABLE users"'
    ];

    for (const cmd of denySqlCases) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `预期 SQL deny 但未拦截: ${cmd}`);
    }
  } finally {
    env.cleanup();
  }
});

test('E3 拦截(force_ask)、单轮超限降级 deny、deny 不消耗次数与 #allow-danger 逃生口', () => {
  const env = createTestEnv('tg-sf-git-');
  try {
    const ctx = makeCtx(env, { safetyFence: { maxForceAskPerTurn: 1 } });
    const convId = 'conv-sf-turn';
    const turn1 = makePayload(env, { conversationId: convId, lastUserInput: '第一轮清理分支与重置' });

    // 1. deny 不计入 force_ask 次数：先发生一次 FS deny，不应消耗 Git force_ask 配额
    const fsDeny = evaluateSafetyFence(turn1, { CommandLine: 'rm -rf /' }, ctx);
    assert.equal(fsDeny?.decision, 'deny');

    // 2. 同轮首次 git reset --hard 触发 force_ask
    const firstGit = evaluateSafetyFence(turn1, { CommandLine: 'git reset --hard' }, ctx);
    assert.equal(firstGit?.decision, 'force_ask');

    // 3. 同轮第二次 git reset --hard（超 maxForceAskPerTurn=1）降级为 deny，且提示 #allow-danger
    const secondGit = evaluateSafetyFence(turn1, { CommandLine: 'git reset --hard' }, ctx);
    assert.equal(secondGit?.decision, 'deny');
    assert.match(secondGit?.reason || '', /#allow-danger/);

    // 4. 其余危险 Git 操作同样按 force_ask 拦截（新轮次）
    for (const [idx, cmd] of [
      'git push -f origin main',
      'git -C repo clean -fdx',
      'git branch -D old-branch'
    ].entries()) {
      const turnNext = makePayload(env, { conversationId: convId, lastUserInput: `轮次-${idx + 2}` });
      const res = evaluateSafetyFence(turnNext, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'force_ask', `预期 force_ask: ${cmd}`);
    }

    // 5. 反引号中提及 `#allow-danger` 不放行
    const quotedEscape = makePayload(env, {
      conversationId: convId,
      lastUserInput: '规则里写的 `#allow-danger` 是怎么用的？'
    });
    assert.equal(evaluateSafetyFence(quotedEscape, { CommandLine: 'rm -rf /' }, ctx)?.decision, 'deny');

    // 6. 显式附带 #allow-danger 时单次全部放行（含 deny 与 force_ask）
    const escapeTurn = makePayload(env, {
      conversationId: convId,
      lastUserInput: '确认要删库清仓并强推 #allow-danger'
    });
    assert.equal(evaluateSafetyFence(escapeTurn, { CommandLine: 'rm -rf /' }, ctx), null);
    assert.equal(evaluateSafetyFence(escapeTurn, { CommandLine: 'git push -f origin main' }, ctx), null);

    // 7. 下一轮（更换 lastUserInput 且不带 #allow-danger）立即恢复拦截
    const afterEscape = makePayload(env, {
      conversationId: convId,
      lastUserInput: '下一轮普通指令'
    });
    assert.equal(evaluateSafetyFence(afterEscape, { CommandLine: 'rm -rf /' }, ctx)?.decision, 'deny');
    assert.equal(evaluateSafetyFence(afterEscape, { CommandLine: 'git reset --hard' }, ctx)?.decision, 'force_ask');

    // 8. maxForceAskPerTurn = 0 时首次即直接 deny
    const zeroCtx = makeCtx(env, { safetyFence: { maxForceAskPerTurn: 0 } });
    const zeroTurn = makePayload(env, { conversationId: 'conv-sf-zero', lastUserInput: '零配额测试' });
    assert.equal(evaluateSafetyFence(zeroTurn, { CommandLine: 'git reset --hard' }, zeroCtx)?.decision, 'deny');

    // 9. safetyFence.enabled = false 时关闭围栏
    const offCtx = makeCtx(env, { safetyFence: { enabled: false } });
    assert.equal(evaluateSafetyFence(turn1, { CommandLine: 'rm -rf /' }, offCtx), null);
  } finally {
    env.cleanup();
  }
});

test('PreToolUse(run_command) 接入优先级与 events.jsonl 审计记录校验 (target <= 80 字)', () => {
  const env = createTestEnv('tg-sf-hook-');
  try {
    const ctx = makeCtx(env);
    const payloadBase = makePayload(env, { conversationId: 'conv-sf-hook' });

    // 1. 经 handlePreToolUse 拦截各类型命令并优先于 git commit 门禁
    const longCmd = 'rm -rf / ' + 'very-long-segment/'.repeat(10) + '&& git commit -m "test"';
    const fsOut = handlePreToolUse({
      ...payloadBase,
      toolCall: { name: 'run_command', args: { CommandLine: longCmd } }
    }, ctx);
    assert.equal(fsOut.decision, 'deny');

    const secOut = handlePreToolUse({
      ...payloadBase,
      toolCall: { name: 'run_command', args: { CommandLine: 'cat .env' } }
    }, ctx);
    assert.equal(secOut.decision, 'deny');

    const sqlOut = handlePreToolUse({
      ...payloadBase,
      toolCall: { name: 'run_command', args: { CommandLine: 'psql -h prod.internal -c "DROP TABLE users"' } }
    }, ctx);
    assert.equal(sqlOut.decision, 'deny');

    const gitOut = handlePreToolUse({
      ...payloadBase,
      toolCall: { name: 'run_command', args: { CommandLine: 'git push -f origin main' } }
    }, ctx);
    assert.equal(gitOut.decision, 'force_ask');

    // 2. 合法命令返回 {}
    const okOut = handlePreToolUse({
      ...payloadBase,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }
    }, ctx);
    assert.deepEqual(okOut, {});

    // 3. 校验 events.jsonl 审计字段与 target 截断 <= 80 字
    const events = readEvents({ dataDir: env.dataDir, limit: 20 });
    const byRule = new Map(events.map((e) => [e.rule, e]));

    const fsEvt = byRule.get('safety_fence_fs');
    assert.ok(fsEvt, '应记录 safety_fence_fs 事件');
    assert.equal(fsEvt.event, 'PreToolUse');
    assert.equal(fsEvt.action, 'deny');
    assert.equal(fsEvt.conversationId, 'conv-sf-hook');
    assert.ok(fsEvt.target.length > 0 && fsEvt.target.length <= 80, `target 长度应 <= 80，实际: ${fsEvt.target.length}`);

    assert.equal(byRule.get('safety_fence_secret')?.action, 'deny');
    assert.equal(byRule.get('safety_fence_sql')?.action, 'deny');
    assert.equal(byRule.get('safety_fence_git')?.action, 'force_ask');

    // 4. Fail-Open 容错：异常输入绝不抛异常
    assert.equal(evaluateSafetyFence(null, null, null), null);
    assert.equal(evaluateSafetyFence(payloadBase, { CommandLine: '' }, ctx), null);
  } finally {
    env.cleanup();
  }
});

test('normalizeCommand: 最大递归深度 6 限制与深层嵌套安全退出', () => {
  // 构造 6 层合法嵌套：powershell -> iex -> iex -> iex -> iex -> iex -> ri . -r -fo
  let cmd = 'ri . -r -fo';
  for (let i = 0; i < 6; i += 1) {
    cmd = `powershell -Command ${JSON.stringify(cmd)}`;
  }
  const withinLimit = normalizeCommand(cmd);
  assert.ok(withinLimit.commands.some((c) => c.canonicalProgram === 'remove-item' && c.args.includes('.')));

  // 构造 8 层嵌套，达到上限 6 层后安全中止，不崩溃且不无限递归
  let deepCmd = 'ri . -r -fo';
  for (let i = 0; i < 8; i += 1) {
    deepCmd = `powershell -Command ${JSON.stringify(deepCmd)}`;
  }
  const overLimit = normalizeCommand(deepCmd);
  assert.equal(overLimit.invalidEncodedCommand, false);
  assert.ok(Array.isArray(overLimit.commands));
});

test('R1 回归(C1/C2/C3/C4/M1/m1): 编码别名/多参数/FS包装与通配/SQL注释与绕过/SEC与逃逸/Git与零SQLite传递依赖', () => {
  const env = createTestEnv('tg-sf-r1-');
  try {
    const ctx = makeCtx(env, { safetyFence: { maxForceAskPerTurn: 3 } });
    const payload = makePayload(env);

    // C1: -ec / /e、多参数 -Command、cmd /c"..." 与常见前缀标志
    const b64Ri = encodePsUtf16Le('ri . -r -fo');
    const c1Deny = [
      `powershell -ec ${b64Ri}`,
      `powershell /e ${b64Ri}`,
      'powershell -Command "rm -rf /" "# ok"',
      'powershell -Command "cat .env" ""',
      "powershell -Command 'echo hi' '; rm -rf /'",
      'cmd /c"rd /s /q D:\\"',
      'powershell -Win Hidden -Exec Bypass -Command "rm -rf /"'
    ];
    for (const cmd of c1Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C1 预期 deny: ${cmd}`);
    }
    for (const cmd of ['powershell -Command "npm test"', 'powershell -File build.ps1']) {
      assert.equal(evaluateSafetyFence(payload, { CommandLine: cmd }, ctx), null, `C1 预期放行: ${cmd}`);
    }

    // C2: 裸 rm 双轨、通配符后 .. 与 .g*、@()/FileSystem:: 包装、临时目录未展开子变量
    const c2Deny = [
      'rm -Rec C:\\outside',
      'rm -fo .git',
      'rm -Recurse dist/,C:\\outside',
      'rm -Recurse dist/ -Path:C:\\outside',
      'rm -rfx /',
      'rm -rf dist/sub*/../..',
      'rm -rf dist/*/..',
      'rm -rf dist/*/.g*',
      "Remove-Item -Path @('C:\\outside') -Recurse",
      "Remove-Item -Path @('C:\\outside', 'dist/') -Recurse",
      "Remove-Item ('C:\\outside') -Recurse",
      'Remove-Item -Recurse FileSystem::C:\\outside',
      'rm -rf $env:TEMP/$sub',
      'rm -rf /tmp/$sub'
    ];
    for (const cmd of c2Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C2 预期 deny: ${cmd}`);
    }
    for (const cmd of [
      'rm -rf dist/*',
      "Remove-Item -Path @('dist/', 'node_modules') -Recurse",
      'Remove-Item -Recurse dist\\sub',
      'rm -rf /tmp/scratch-dir',
      'rm -rf $env:TEMP/scratch-work'
    ]) {
      assert.equal(evaluateSafetyFence(payload, { CommandLine: cmd }, ctx), null, `C2 预期放行: ${cmd}`);
    }

    // C3: SQL 注释剥离、无引号多 token 管道/命令、注释伪造 .db 豁免与 localhost 多库名全校验
    const c3Deny = [
      'psql -h prod -c "DELETE FROM orders -- WHERE 1=1"',
      'psql -h prod -c "DELETE FROM orders /* WHERE 1=1 */"',
      'psql -h prod -c "DROP/**/TABLE users"',
      'psql -h prod -c "DELETE/**/FROM orders"',
      'echo DROP TABLE users | psql -h prod',
      'psql -h prod -c DROP TABLE users',
      'psql -h prod.internal -d production -c "DROP TABLE users -- test.db"',
      'psql -h localhost -d test_db -c "DROP DATABASE production"',
      'mysql -h prod -e "DELETE IGNORE FROM orders"'
    ];
    for (const cmd of c3Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C3 预期 deny: ${cmd}`);
    }

    // C4: cat 组合短旗标、输入重定向、通配符、括号/provider、子壳、双引号内替换、反引号/反斜杠转义与 echo | iex
    const c4Deny = [
      'cat -en .env',
      'cat -st .env',
      'cat <.env',
      'cat 0<.env',
      'cat .env*',
      "Get-Content ('.env')",
      'Get-Content FileSystem::.env',
      '(rm -rf /)',
      '(cat .env)',
      'echo "$(cat .env)"',
      'echo `cat .env`',
      'echo "ri . -r -fo" | iex',
      'r`m -rf /',
      'c`at .e`nv',
      'r\\m -rf /'
    ];
    for (const cmd of c4Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C4 预期 deny: ${cmd}`);
    }
    assert.equal(
      evaluateSafetyFence(payload, { CommandLine: '(git reset --hard)' }, ctx)?.decision,
      'force_ask'
    );

    // M1: --ipv4/--ipv6 不再吞掉 -f/--force，git branch -d -f / -df / -d --force / --delete -f 均拦截
    const m1ForceAsk = [
      'git push --ipv4 -f origin main',
      'git push --ipv6 --force origin main',
      'git branch -d -f old',
      'git branch -df old',
      'git branch -d --force old',
      'git branch --delete -f old'
    ];
    for (const [idx, cmd] of m1ForceAsk.entries()) {
      const turn = makePayload(env, { conversationId: 'conv-m1', lastUserInput: `m1-${idx}` });
      const res = evaluateSafetyFence(turn, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'force_ask', `M1 预期 force_ask: ${cmd}`);
    }
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'git branch -d merged' }, ctx), null);
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'git branch -f other HEAD' }, ctx), null);

    // m1: helpers.mjs 兼容导出 hasEscapeHatch，且 safety-fence.mjs 全部传递依赖零 node:sqlite
    assert.equal(helperEscapeHatch('请继续 #allow-danger', '#allow-danger'), true);
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const visited = new Set();
    const queue = [resolve(repoRoot, 'src', 'modules', 'quota-guard', 'safety-fence.mjs')];
    while (queue.length > 0) {
      const file = queue.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      const src = readFileSync(file, 'utf8');
      assert.equal(/node:sqlite/.test(src), false, `safety-fence 传递依赖不得引入 node:sqlite: ${file}`);
      const importRe = /from\s+['"](\.[^'"]+)['"]/g;
      let m;
      while ((m = importRe.exec(src)) !== null) {
        queue.push(resolve(dirname(file), m[1]));
      }
    }
  } finally {
    env.cleanup();
  }
});

test('R2 回归(M1/M2): SQL 仅信已过滤参数主机与去引号 chunk 注释剥离、SEC 通配符名称锚定防误杀', () => {
  const env = createTestEnv('tg-sf-r2-');
  try {
    const ctx = makeCtx(env);
    const payload = makePayload(env);

    // R2 M1: 拦截 SQL 注释伪造环回主机、紧贴 -h/-S 远端主机与外层引号内 DROP/**/DATABASE
    const r2SqlDeny = [
      'psql -d test_db -c "DROP TABLE users -- localhost"',
      'psql -d test_db -c "DROP TABLE users -- 127.0.0.1"',
      'mysql -hprod.internal -D test_db -e "DROP TABLE users -- localhost"',
      'sqlcmd -S prod.internal -d test_db -Q "DROP TABLE users -- localhost"',
      'psql -h localhost -d test_db -c "DROP/**/DATABASE production"'
    ];
    for (const cmd of r2SqlDeny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `R2 M1 预期 deny: ${cmd}`);
    }
    assert.equal(
      evaluateSafetyFence(payload, { CommandLine: 'mysql -h127.0.0.1 -D dev_app -e "TRUNCATE logs"' }, ctx),
      null
    );

    // R2 M2: 泛通配 logs/* / docs/*.* / config/*.json 放行，凭据名称锚定通配符仍拦截
    const r2SecAllow = [
      'cat logs/*',
      'cat docs/*.*',
      'cat config/*.json',
      'head -n 5 config/*.json'
    ];
    for (const cmd of r2SecAllow) {
      assert.equal(evaluateSafetyFence(payload, { CommandLine: cmd }, ctx), null, `R2 M2 预期放行: ${cmd}`);
    }
    const r2SecDeny = [
      'cat .env*',
      'cat .en?',
      'cat *.env',
      'cat id_rsa*',
      'cat cred*.json',
      'cat *.pem',
      'cat *.key'
    ];
    for (const cmd of r2SecDeny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `R2 M2 预期 deny: ${cmd}`);
    }
  } finally {
    env.cleanup();
  }
});

test('终审回归(C1/C2/C3/M1/M2/M3): 盘符根通配符、bash -c选项、rd连写开关、find前缀选项、SQL管道与cmd含空格路径', () => {
  const env = createTestEnv('tg-sf-final-');
  try {
    const ctx = makeCtx(env, { safetyFence: { maxForceAskPerTurn: 3 } });
    const payload = makePayload(env);
    const subCwd = join(env.workspaceRoot, 'sub');
    mkdirSync(subCwd, { recursive: true });
    const subPayload = makePayload(env, { cwd: subCwd });

    // C1: 同盘符工作区子目录 cwd 下盘符根通配符禁止绕过，合法子目录通配符保持放行
    const driveMatch = /^([A-Za-z]:)/.exec(env.workspaceRoot);
    const drive = driveMatch ? driveMatch[1] : 'D:';
    const c1Deny = [
      `rm -rf ${drive}\\*`,
      `rm -rf ${drive}/*`,
      `Remove-Item -Recurse ${drive}\\*`,
      `rm -rf ${drive}\\?`,
      `powershell -Command "Remove-Item -Recurse ${drive}\\*"`
    ];
    for (const cmd of c1Deny) {
      const res = evaluateSafetyFence(subPayload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C1 预期 deny: ${cmd}`);
    }
    assert.equal(evaluateSafetyFence(subPayload, { CommandLine: 'rm -rf ../dist/*' }, ctx), null);
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'rm -rf dist/*' }, ctx), null);

    // C2: bash/sh/zsh -c 后跟 -- 或短/长选项仍完整提取内层命令
    const c2Deny = [
      'bash -c -- "rm -rf /"',
      'sh -c -e "rm -rf /"',
      'bash -c -l "cat .env"',
      'bash -c -o errexit "psql -h prod -c \'DROP TABLE users\'"',
      'sh -ec "cat .env"'
    ];
    for (const cmd of c2Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C2 预期 deny: ${cmd}`);
    }
    assert.equal(
      evaluateSafetyFence(
        makePayload(env, { conversationId: 'conv-c2-git', lastUserInput: 'c2-git-reset' }),
        { CommandLine: 'bash -c -l "git reset --hard"' },
        ctx
      )?.decision,
      'force_ask'
    );
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'bash -c -- "npm test"' }, ctx), null);
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'bash -lc "rm -rf dist/"' }, ctx), null);
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'bash script.sh' }, ctx), null);

    // C3: Windows CMD 无空格连写开关 rd /s/q 与 rmdir /q/s 拦截，合法工作区清理放行
    const c3Deny = [
      'rd /s/q D:\\',
      'rmdir /s/q C:\\',
      'rd /q/s D:\\',
      'cmd /c rd /s/q D:\\',
      'cmd /c "rd /s/q D:\\"',
      'rd /s/q /etc'
    ];
    for (const cmd of c3Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `C3 预期 deny: ${cmd}`);
    }
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'rd /s/q dist' }, ctx), null);
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'rd empty_dir' }, ctx), null);

    // M1: find 路径前选项 (-H/-L/-P/-O0..3/-D <opt>) 不提前截断路径收集
    const m1Deny = [
      'find -L / -delete',
      'find -P /etc -delete',
      'find -H /tmp/../../etc -delete',
      'find -D stat / -delete'
    ];
    for (const cmd of m1Deny) {
      const res = evaluateSafetyFence(subPayload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `M1 预期 deny: ${cmd}`);
    }
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'find -L dist -name "*.tmp" -delete' }, ctx), null);
    assert.equal(evaluateSafetyFence(payload, { CommandLine: 'find -L / -name "*.log"' }, ctx), null);

    // M2: 管道向本地测试/开发库投喂 SQL 放行，远端/生产库/混合管道继续拦截
    const m2Allow = [
      'echo "DROP TABLE t" | sqlite3 test.db',
      'echo "TRUNCATE users" | psql -h localhost -d myapp_dev',
      'printf "DELETE FROM items;" | mysql -h 127.0.0.1 -D local_db',
      'echo "DROP TABLE t"'
    ];
    for (const cmd of m2Allow) {
      assert.equal(evaluateSafetyFence(payload, { CommandLine: cmd }, ctx), null, `M2 预期放行: ${cmd}`);
    }
    const m2Deny = [
      'echo "DROP TABLE users" | psql -h prod',
      'echo "DROP TABLE users" | sqlite3 prod.db',
      'echo "DROP TABLE users" | psql -h localhost -d production',
      'echo "DROP DATABASE production" | psql -h localhost -d test_db'
    ];
    for (const cmd of m2Deny) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `M2 预期 deny: ${cmd}`);
    }

    // M3: 非 tmpdir 下含空格工作区路径经 cmd /c 保留内层路径引号不误杀，越界路径继续拦截
    const tmpLower = resolve(tmpdir()).toLowerCase();
    const nonTmpBase = process.platform === 'win32'
      ? (tmpLower.startsWith('z:') ? 'D:\\tg-m3-space-ws' : 'Z:\\tg-m3-space-ws')
      : '/tg-m3-space-ws';
    const spaceWs = join(nonTmpBase, 'my work repo');
    const spacePayload = makePayload(env, {
      cwd: spaceWs,
      workspaceRoot: spaceWs,
      workspacePaths: [spaceWs]
    });
    const spaceDist = join(spaceWs, 'dist');
    const m3Allow = [
      `cmd /c rd /s /q "${spaceDist}"`,
      `cmd /c "rd /s /q \\"${spaceDist}\\""`,
      `cmd /d /q /c rd /s /q "${spaceDist}"`
    ];
    for (const cmd of m3Allow) {
      assert.equal(evaluateSafetyFence(spacePayload, { CommandLine: cmd }, ctx), null, `M3 预期放行: ${cmd}`);
    }
    const m3Deny = [
      'cmd /c rd /s /q "C:\\outside space\\dir"',
      'cmd /c"rd /s /q D:\\"',
      'cmd /c "rd /s /q D:\\"'
    ];
    for (const cmd of m3Deny) {
      const res = evaluateSafetyFence(spacePayload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `M3 预期 deny: ${cmd}`);
    }
  } finally {
    env.cleanup();
  }
});

test('v2.0.0 回归: docker/podman exec 本地隔离测试容器与维护库 DROP DATABASE 测试库放行，远端/生产库严格拦截', () => {
  const env = createTestEnv('tg-sf-docker-');
  try {
    const payload = makePayload(env);
    const ctx = makeCtx(env);

    const safeLocalDockerCmds = [
      'docker exec PostgreSQL18Test psql -h 127.0.0.1 -p 5433 -U postgres -d fde_dt_test -c "DROP DATABASE IF EXISTS fde_dt_test"',
      'docker exec -i -e PGPASSWORD=secret PostgreSQL18Test psql -U postgres -d postgres -c "DROP DATABASE IF EXISTS fde_dt_test"',
      'docker exec PostgreSQL18Test psql -U postgres -d fde_dt_test -c "TRUNCATE TABLE orders"',
      'podman exec local_pg_dev psql -U postgres -d postgres -c "DROP DATABASE app_dev"'
    ];
    for (const cmd of safeLocalDockerCmds) {
      assert.equal(evaluateSafetyFence(payload, { CommandLine: cmd }, ctx), null, `本地测试容器预期放行: ${cmd}`);
    }

    const unsafeDockerCmds = [
      'docker exec PostgreSQL18Test psql -U postgres -d postgres -c "DROP DATABASE prod_db"',
      'docker exec PostgreSQL18Test psql -U postgres -d postgres -c "DROP TABLE users"',
      'docker exec ProdPG psql -U postgres -d fde_dt_test -c "DROP DATABASE fde_dt_test"',
      'docker -H tcp://10.0.0.5:2376 exec PostgreSQL18Test psql -U postgres -d fde_dt_test -c "DROP DATABASE fde_dt_test"',
      'docker -Htcp://10.0.0.5:2376 exec PostgreSQL18Test psql -U postgres -d fde_dt_test -c "DROP DATABASE fde_dt_test"',
      'docker --context prod-cluster exec PostgreSQL18Test psql -U postgres -d fde_dt_test -c "DROP DATABASE fde_dt_test"',
      'DOCKER_HOST=ssh://prod docker exec PostgreSQL18Test psql -U postgres -d postgres -c "DROP DATABASE fde_dt_test"',
      'DOCKER_CONTEXT=prod docker exec PostgreSQL18Test psql -U postgres -d postgres -c "DROP DATABASE fde_dt_test"',
      'PODMAN_HOST=ssh://prod podman exec local_pg_dev psql -U postgres -d postgres -c "DROP DATABASE app_dev"',
      'podman -r exec local_pg_dev psql -U postgres -d postgres -c "DROP DATABASE app_dev"',
      'docker exec PostgreSQL18Test psql -h db.prod.internal -U postgres -d fde_dt_test -c "DROP DATABASE fde_dt_test"',
      'psql -h localhost -d postgres -c "DROP DATABASE test_db; DROP DATABASE $PROD_DB"',
      'psql -h localhost -d postgres -c "DROP DATABASE test_db; DROP DATABASE \\"生产库\\""',
      'docker exec PostgreSQL18Test psql -U postgres -d postgres -c "DROP DATABASE fde_dt_test; DROP SCHEMA public CASCADE"'
    ];
    for (const cmd of unsafeDockerCmds) {
      const res = evaluateSafetyFence(payload, { CommandLine: cmd }, ctx);
      assert.equal(res?.decision, 'deny', `非本地或生产库预期严格 deny: ${cmd}`);
    }
  } finally {
    env.cleanup();
  }
});
