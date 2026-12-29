import './helpers/isolate-tiangong-home.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addPersonalDocSource,
  getPersonalDocsConfig,
  loadPersonalDocsIndex,
  matchPersonalDocsForContext,
  parseMarkdownSections,
  personalDocAllowsHost,
  removePersonalDocSource,
  renderPersonalDocReminderBlock,
  renderPersonalDocsSummaryLine,
  searchPersonalDocs,
  setPersonalDocsEnabled
} from '../src/core/personal-docs.mjs';
import {
  auditPersonalRules,
  formatPersonalRulesAuditText
} from '../src/core/personal-rules-audit.mjs';
import { runPersonalRulesAuditCli } from '../src/cli/personal-rules-audit-cli.mjs';
import { searchMemoryEntries } from '../src/core/memory-service.mjs';
import { formatMemorySearchResult } from '../src/mcp/server.mjs';
import {
  applyMemoryDeliveryPreToolUse,
  evaluateMemoryDeliveryPreInvocation
} from '../src/modules/quota-guard/memory-delivery.mjs';
import {
  detectPersonalRulesTidyIntent,
  evaluateOnDemandConfigInject
} from '../src/modules/quota-guard/on-demand-inject.mjs';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';
import { createMemoryConsoleRpc } from '../src/sidecar/memory-console-rpc.mjs';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-pdocs-'));
  const dataDir = join(root, 'plugin-data');
  const homeDir = join(root, 'user-home');
  const agConfigRoot = join(homeDir, '.gemini', 'config');
  const claudeConfigDir = join(homeDir, '.claude');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(agConfigRoot, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  const cleanup = () => {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  };
  return { root, dataDir, homeDir, agConfigRoot, claudeConfigDir, cleanup };
}

describe('personal-docs 节级解析与安全隔离', () => {
  it('按 ##/### 切分精确行号并忽略 fenced code block 内的 # 注释', () => {
    const md = [
      '# 工程脚本规范',
      '',
      '## Windows 编码与脚本',
      '<!-- tg: hosts=antigravity,windows; keywords=pwsh,BOM; paths=**/*.ps1 -->',
      'PowerShell 5.1 脚本必须带 UTF-8 BOM，JSON 配置不能带 BOM。',
      '```bash',
      '## 这不是标题',
      '### 这也不是标题',
      'echo "ok"',
      '```',
      '',
      '## 容器维护',
      '### Docker 本地卷',
      '<!-- tg: commands=docker run; keywords=valkey,postgres -->',
      '本地容器使用 `docker run` 启动，`D:/Docker_Volume` 持久挂载。'
    ].join('\n');

    const sections = parseMarkdownSections(md, { filePath: '/tmp/rules/windows-shell.md' });
    assert.equal(sections.length, 2);
    assert.equal(sections[0].title, 'Windows 编码与脚本');
    assert.equal(sections[0].startLine, 3);
    assert.equal(sections[0].endLine, 10);
    assert.equal(sections[0].mode, 'content');
    assert.deepEqual(sections[0].hosts, ['antigravity', 'windows']);
    assert.ok(sections[0].keywords.includes('BOM'));
    assert.ok(sections[0].paths.includes('**/*.ps1'));

    assert.equal(sections[1].title, 'Docker 本地卷');
    assert.equal(sections[1].sectionPath, '工程脚本规范 / 容器维护 / Docker 本地卷');
    assert.equal(sections[1].startLine, 13);
    assert.equal(sections[1].endLine, 15);
    assert.ok(sections[1].commands.includes('docker run'));
  });

  it('敏感环境档案自动判定为 pointer 模式且绝不泄露正文与内网细节', () => {
    const md = [
      '# 本机环境与工具链',
      '本文件含本机凭据信息，不要外传。',
      '',
      '## 服务器与发布',
      '### 生产节点 Alpha',
      'SSH 地址 10.20.30.40，内部端口 22822，密钥 ~/.ssh/prod_key。',
      '数据库密码位于 /root/.secret-init。'
    ].join('\n');

    const sections = parseMarkdownSections(md, { filePath: 'C:/Users/demo/.claude/notes/本机环境.md' });
    assert.equal(sections.length, 1);
    const sec = sections[0];
    assert.equal(sec.mode, 'pointer');
    assert.equal(sec.sensitive, true);
    assert.equal(sec.body, '');
    assert.ok(!sec.snippet.includes('10.20.30.40'));
    assert.ok(!sec.snippet.includes('22822'));
    assert.ok(!sec.snippet.includes('prod_key'));
    assert.ok(sec.snippet.includes('L5-L7'));

    const rendered = renderPersonalDocReminderBlock(sec, { kind: 'keyword', value: 'Alpha' });
    assert.ok(rendered.includes('#L5-L7'));
    assert.ok(!rendered.includes('10.20.30.40'));
    assert.ok(!rendered.includes('prod_key'));
  });

  it('mode=pointer 文件锁定不可被节内 mode=content 反降级，且不抽取正文反引号进索引', () => {
    const md = [
      '# 内部操作手册',
      '## 维护命令',
      '<!-- tg: mode=content -->',
      '执行 `secret-tool deploy` 访问 `/etc/internal-secret.conf`。'
    ].join('\n');
    const sections = parseMarkdownSections(md, { filePath: '/tmp/plain-manual.md', mode: 'pointer', sensitive: false });
    assert.equal(sections.length, 1);
    assert.equal(sections[0].mode, 'pointer');
    assert.equal(sections[0].body, '');
    assert.equal(sections[0].commands.length, 0);
    assert.equal(sections[0].paths.length, 0);
    assert.ok(!sections[0].keywords.includes('secret-tool'));
  });

  it('支持 # H1 下方文件级 tg 注释继承 hosts/单节关键词，并过滤报错英文句避免误收进 commands', () => {
    const singleSecDoc = [
      '# 服务器运维：node-x',
      '<!-- tg: hosts=windows; mode=pointer; sensitive=true; keywords=aTrust,VictoriaMetrics,22822 -->',
      '',
      '## 云服务器',
      '### node-x（2026-12-11 初始化）',
      '内部维护信息。'
    ].join('\n');
    const singleRes = parseMarkdownSections(singleSecDoc, { filePath: '/tmp/notes/server-x.md' });
    assert.equal(singleRes.length, 1);
    assert.deepEqual(singleRes[0].hosts, ['windows']);
    assert.ok(singleRes[0].keywords.includes('aTrust'));
    assert.ok(singleRes[0].keywords.includes('VictoriaMetrics'));
    assert.equal(singleRes[0].mode, 'pointer');

    const cmdNoiseDoc = [
      '# 开发避坑',
      '## worktree 限制',
      '删除若报 `Filename too long` 或 `Connection reset by peer`，先执行 `git worktree remove` 再清理，慎用 `git reset --hard`。'
    ].join('\n');
    const cmdRes = parseMarkdownSections(cmdNoiseDoc, { filePath: '/tmp/rules/dev.md' });
    assert.equal(cmdRes.length, 1);
    assert.ok(cmdRes[0].commands.includes('git worktree'));
    assert.ok(cmdRes[0].commands.includes('git reset'));
    assert.ok(!cmdRes[0].commands.includes('filename too'));
    assert.ok(!cmdRes[0].commands.includes('connection reset'));

    // 4 字母强技术词（如 Vite）与全大写缩写（如 HMR/BOM）单命中即触发
    const hitVite = matchPersonalDocsForContext([
      { id: 'pdoc_v', title: '前端页面排错', filePath: '/tmp/dev.md', keywords: ['Vite', 'HMR'], paths: [], commands: [], errorCategories: [] }
    ], { invocationNum: 0, userText: '我用 Vite 改代码还是旧报错' });
    assert.equal(hitVite.length, 1);

    // 开局紧凑双分组节名目录：展示短节名（去除括号内日期/初始化附注）并区分正文与敏感指针
    const summary = renderPersonalDocsSummaryLine([...cmdRes, ...singleRes]);
    assert.ok(summary.includes('情景规则（1 节，命中直出正文）：worktree 限制'));
    assert.ok(summary.includes('环境档案（1 节，敏感指针按需定点读）：node-x'));
    assert.ok(!summary.includes('2026-12-11'));
  });

  it('hosts 与 OS 标签分别独立过滤', () => {
    assert.equal(personalDocAllowsHost({ hosts: [] }, 'antigravity', 'win32'), true);
    assert.equal(personalDocAllowsHost({ hosts: ['claude'] }, 'antigravity', 'win32'), false);
    assert.equal(personalDocAllowsHost({ hosts: ['antigravity', 'windows'] }, 'antigravity', 'win32'), true);
    assert.equal(personalDocAllowsHost({ hosts: ['antigravity', 'windows'] }, 'antigravity', 'linux'), false);
    assert.equal(personalDocAllowsHost({ hosts: ['windows'] }, 'claude', 'win32'), true);
  });
});

describe('personal-docs 发现、缓存、检索与记忆投递融合', () => {
  it('默认 personal 目录免配置自动索引、支持 mtime 增量缓存并跳过 core-rules.md', () => {
    const env = makeTempEnv();
    try {
      const pDir = join(env.dataDir, '.tiangong-home', 'personal');
      mkdirSync(join(pDir, 'rules'), { recursive: true });
      writeFileSync(join(pDir, 'core-rules.md'), '# 常驻核\n核心原则。\n', 'utf8');
      const ruleFile = join(pDir, 'rules', 'git-workflow.md');
      writeFileSync(ruleFile, [
        '# Git 习惯',
        '## 提交规范',
        '<!-- tg: keywords=提交信息,git; commands=git commit -->',
        '提交前先构建并全绿测试，标题用中文且不加 emoji。'
      ].join('\n'), 'utf8');

      const first = loadPersonalDocsIndex({ dataDir: env.dataDir, homeDir: env.homeDir, host: 'antigravity' });
      assert.equal(first.enabled, true);
      assert.equal(first.fromCache, false);
      assert.equal(first.stats.fileCount, 1);
      assert.equal(first.stats.sectionCount, 1);
      assert.equal(first.entries[0].title, '提交规范');

      const second = loadPersonalDocsIndex({ dataDir: env.dataDir, homeDir: env.homeDir, host: 'antigravity' });
      assert.equal(second.fromCache, true);
      assert.equal(second.stats.sectionCount, 1);

      // 登记外部只读环境文档
      const envNote = join(env.claudeConfigDir, 'notes', '本机环境.md');
      mkdirSync(join(env.claudeConfigDir, 'notes'), { recursive: true });
      writeFileSync(envNote, '# 本机环境\n\n## 网络\n### 代理分流配置\n本地代理规则说明。\n', 'utf8');

      const added = addPersonalDocSource({ path: envNote, mode: 'pointer', sensitive: true }, { dataDir: env.dataDir, homeDir: env.homeDir });
      assert.equal(added.ok, true);
      const third = loadPersonalDocsIndex({ dataDir: env.dataDir, homeDir: env.homeDir, host: 'antigravity' });
      assert.equal(third.stats.fileCount, 2);
      assert.equal(third.stats.pointerCount, 1);
      assert.equal(third.stats.contentCount, 1);

      // memory_search 融合检索（即使记忆库 0 条也能搜到个人文档，且不带 #id）
      const searchRes = searchMemoryEntries({ query: '代理分流' }, { dataDir: env.dataDir, homeDir: env.homeDir, host: 'antigravity' });
      assert.equal(searchRes.ok, true);
      assert.equal(searchRes.personalDocs.length, 1);
      assert.equal(searchRes.personalDocs[0].mode, 'pointer');
      const formatted = formatMemorySearchResult(searchRes, '代理分流');
      assert.ok(formatted.includes('【个人规则与环境文档】'));
      assert.ok(formatted.includes('#L4-L5'));
      assert.ok(!formatted.includes('本地代理规则说明'));

      // 移除外部源与停用开关
      const removed = removePersonalDocSource(envNote, { dataDir: env.dataDir, homeDir: env.homeDir });
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, true);
      setPersonalDocsEnabled(false, { dataDir: env.dataDir, homeDir: env.homeDir });
      const cfg = getPersonalDocsConfig({ dataDir: env.dataDir, homeDir: env.homeDir });
      assert.equal(cfg.config.enabled, false);
    } finally {
      env.cleanup();
    }
  });

  it('memory-delivery 开局追加 1 行目录、情境按需投递且自动去重常驻规则', () => {
    const env = makeTempEnv();
    try {
      const pDir = join(env.dataDir, '.tiangong-home', 'personal', 'rules');
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, 'cad-rules.md'), [
        '# 专业领域规范',
        '## CAD 建模与验收',
        '<!-- tg: keywords=CAD建模,标注链; commands=sculta build -->',
        '按 CAD 建模时先放大节点看清截面，标注链与图形冲突以标注链为准。'
      ].join('\n'), 'utf8');

      const ctx = {
        dataDir: env.dataDir,
        homeDir: env.homeDir,
        agConfigRoot: env.agConfigRoot,
        appDataDir: join(env.root, 'app-data'),
        now: Date.now(),
        settings: DEFAULT_SETTINGS
      };

      // 新会话首轮：同时触发开局 1 行目录与首轮关键词情境投递
      const r0 = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-pdoc-1',
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '请帮我按 CAD建模 规范核对一下这个支架标注链'
      }, ctx, { budgetMs: 200 });

      assert.ok(Array.isArray(r0.injectSteps) && r0.injectSteps.length >= 2);
      const texts = r0.injectSteps.map((s) => s.systemMessage.systemMessage).join('\n');
      assert.ok(texts.includes('【天工个人规则与环境索引】'));
      assert.ok(texts.includes('[个人规则] 专业领域规范 / CAD 建模与验收'));
      assert.ok(texts.includes('以标注链为准'));

      // PreToolUse 命令命中非阻断入队（使用另一会话避免已被首轮去重）
      const preRes = applyMemoryDeliveryPreToolUse({
        conversationId: 'conv-pdoc-2',
        lastUserInput: '构建模型',
        toolCall: { name: 'run_command', args: { CommandLine: 'sculta build part.sculta' } }
      }, ctx, {});
      assert.equal(preRes.decision, undefined);

      const rNext = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-pdoc-2',
        invocationNum: 1,
        initialNumSteps: 3,
        lastUserInput: '构建模型'
      }, ctx, { budgetMs: 200 });
      const nextText = (rNext.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\n');
      assert.ok(nextText.includes('命令命中「sculta build」'));
    } finally {
      env.cleanup();
    }
  });
});

describe('personal-rules-audit 膨胀体检、通道 I 与侧栏 RPC', () => {
  it('递归展开 @ 引用、检出跨宿主无效条款与未索引超长文档，并验证 CLI 退出码', () => {
    const env = makeTempEnv();
    try {
      const notesDir = join(env.claudeConfigDir, 'notes');
      mkdirSync(notesDir, { recursive: true });
      const bigNote = join(notesDir, '本机环境.md');
      const noteLines = ['# 本机环境', '## 网络'];
      for (let i = 0; i < 165; i += 1) noteLines.push(`- 运维配置记录条目 ${i}`);
      writeFileSync(bigNote, noteLines.join('\n'), 'utf8');

      const claudeMd = join(env.claudeConfigDir, 'CLAUDE.md');
      writeFileSync(claudeMd, [
        '# 全局约定',
        '- 调用 start_session 时 prompt 必填。',
        '- update_plan 不与其他调用同发。',
        '- Git Bash 的 /tmp 不能直接交给 Windows Python，用 pwd -W 取路径。',
        `- 本机环境档案见 \`${bigNote}\`。`
      ].join('\n'), 'utf8');

      const agAgents = join(env.agConfigRoot, 'AGENTS.md');
      writeFileSync(agAgents, `@[全局约定](${claudeMd})\n`, 'utf8');

      const report = auditPersonalRules({
        host: 'antigravity',
        homeDir: env.homeDir,
        agConfigRoot: env.agConfigRoot,
        claudeConfigDir: env.claudeConfigDir,
        dataDir: env.dataDir
      });
      assert.equal(report.status, 'warn');
      assert.equal(report.shouldSuggestTidy, true);
      assert.equal(report.summary.expandedFiles, 2);
      assert.ok(report.summary.crossHostIssueCount >= 3);
      assert.equal(report.summary.unindexedLargeDocCount, 1);

      const textOut = formatPersonalRulesAuditText(report);
      assert.ok(textOut.includes('跨宿主无效条款'));
      assert.ok(textOut.includes('未接入节级索引的超长参考文档'));

      // CLI 输出校验
      const cliRes = runPersonalRulesAuditCli([
        '--host', 'antigravity',
        '--home', env.homeDir,
        '--ag-config-root', env.agConfigRoot,
        '--claude-dir', env.claudeConfigDir,
        '--data-dir', env.dataDir,
        '--text'
      ]);
      assert.equal(cliRes.exitCode, 3);
      assert.ok(cliRes.stdout.includes('【天工个人规则与环境文档体检】'));
      assert.ok(cliRes.stdout.includes('tg-done cli=personal-rules-audit ok=false exit=3 outcome=warnings'));

      // 把超长文档登记为个人文档源并改写为干净常驻核后，应转为 healthy
      addPersonalDocSource({ path: bigNote, mode: 'pointer', sensitive: true }, { dataDir: env.dataDir, homeDir: env.homeDir });
      writeFileSync(agAgents, '# 极简通用核\n- 中文简洁沟通。\n- 不编造结论。\n', 'utf8');
      const cleanReport = auditPersonalRules({
        host: 'antigravity',
        homeDir: env.homeDir,
        agConfigRoot: env.agConfigRoot,
        claudeConfigDir: env.claudeConfigDir,
        dataDir: env.dataDir
      });
      assert.equal(cleanReport.status, 'healthy');
      assert.equal(cleanReport.summary.crossHostIssueCount, 0);
      assert.equal(cleanReport.summary.unindexedLargeDocCount, 0);
    } finally {
      env.cleanup();
    }
  });

  it('通道 I：意图精准唤醒、开发语境不误触、膨胀轻提醒 7 天冷却', () => {
    assert.equal(detectPersonalRulesTidyIntent('帮我整理瘦身一下个人规则和环境文档'), true);
    assert.equal(detectPersonalRulesTidyIntent('不用整理个人规则，直接修 Bug'), false);
    assert.equal(detectPersonalRulesTidyIntent('在天工源码里实现个人规则拆分模块'), false);

    const env = makeTempEnv();
    try {
      const claudeMd = join(env.claudeConfigDir, 'CLAUDE.md');
      writeFileSync(claudeMd, '- 使用 start_session 派子会话，不要在 bash 里写 heredoc。\n', 'utf8');
      writeFileSync(join(env.agConfigRoot, 'AGENTS.md'), `@[全局约定](${claudeMd})\n`, 'utf8');

      const baseCtx = {
        settings: DEFAULT_SETTINGS,
        dataDir: env.dataDir,
        homeDir: env.homeDir,
        agConfigRoot: env.agConfigRoot,
        claudeConfigDir: env.claudeConfigDir,
        appDataDir: join(env.root, 'app-data'),
        now: 1766700000000
      };

      // I-1：明确意图唤醒托管规程 + 实时账单；同轮后续工具步骤 initialNumSteps 递增时严禁重复刷屏
      const tidyRes = evaluateOnDemandConfigInject({
        conversationId: 'conv-tidy-1',
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '帮我整理一下个人规则，把太长的全局规则拆分建索引'
      }, baseCtx, {});
      assert.ok(tidyRes?.injectSteps?.some((s) => s.systemMessage.systemMessage.includes('【天工个人规则瘦身与节级索引托管规程')));
      const tidyResStep2 = evaluateOnDemandConfigInject({
        conversationId: 'conv-tidy-1',
        invocationNum: 2,
        initialNumSteps: 6,
        lastUserInput: '帮我整理一下个人规则，把太长的全局规则拆分建索引'
      }, baseCtx, {});
      assert.equal(
        Boolean(tidyResStep2?.injectSteps?.some((s) => s.systemMessage.systemMessage.includes('【天工个人规则瘦身与节级索引托管规程'))),
        false,
        '同一用户轮次 initialNumSteps 递增时不得重复注入个人规则整理规程'
      );

      // I-2：普通新会话首轮触发 1 次轻提醒，随后 7 天冷却内不再重复
      const hint1 = evaluateOnDemandConfigInject({
        conversationId: 'conv-hint-1',
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '帮我看一下这个排序算法怎么写'
      }, baseCtx, {});
      assert.ok(hint1?.injectSteps?.some((s) => s.systemMessage.systemMessage.includes('【天工个人规则健康提示】')));

      const hint2 = evaluateOnDemandConfigInject({
        conversationId: 'conv-hint-2',
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '再来一个新会话看排序'
      }, { ...baseCtx, now: baseCtx.now + 3600 * 1000 }, {});
      assert.equal(Boolean(hint2?.injectSteps?.some((s) => s.systemMessage.systemMessage.includes('【天工个人规则健康提示】'))), false);

      // dryRun 零写盘校验（隔离新 dataDir）
      const dryDataDir = join(env.root, 'dry-data');
      mkdirSync(dryDataDir, { recursive: true });
      const dryRes = evaluateOnDemandConfigInject({
        conversationId: 'conv-dry-1',
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '帮我整理瘦身一下个人规则'
      }, { ...baseCtx, dataDir: dryDataDir, dryRun: true }, {});
      assert.ok(dryRes?.injectSteps?.length >= 1);
      const dryHintAfter = evaluateOnDemandConfigInject({
        conversationId: 'conv-dry-2',
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: '查看另一个问题'
      }, { ...baseCtx, dataDir: dryDataDir, dryRun: true }, {});
      assert.ok(dryHintAfter?.injectSteps?.some((s) => s.systemMessage.systemMessage.includes('【天工个人规则健康提示】')));

      // tiangongHome 显式覆盖全链路一致（配置写入与检索读取指向同一目录）
      const altHome = join(env.root, 'alt-tg-home');
      mkdirSync(altHome, { recursive: true });
      const altDoc = join(env.root, 'alt-note.md');
      writeFileSync(altDoc, '# 专项档案\n## 特殊标识XYZ\n专用内容。\n', 'utf8');
      const altAdded = addPersonalDocSource({ path: altDoc, mode: 'content' }, { dataDir: env.dataDir, tiangongHome: altHome, homeDir: env.homeDir });
      assert.equal(altAdded.ok, true);
      const altSearch = searchMemoryEntries({ query: '特殊标识XYZ' }, { dataDir: env.dataDir, tiangongHome: altHome, homeDir: env.homeDir });
      assert.equal(altSearch.personalDocs.length, 1);
    } finally {
      env.cleanup();
    }
  });

  it('Sidecar RPC 支持 personalDocs.getStatus / setEnabled / addSource / removeSource', async () => {
    const env = makeTempEnv();
    try {
      const note = join(env.root, 'my-ops.md');
      writeFileSync(note, '# 运维手册\n## 备份\n每日备份说明。\n', 'utf8');
      const rpc = createMemoryConsoleRpc({ dataDir: env.dataDir, broadcastEvolutionUpdated: () => {} });

      const added = await rpc.dispatch('personalDocs.addSource', { path: note, mode: 'pointer', sensitive: true });
      assert.equal(added.ok, true);
      const status = await rpc.dispatch('personalDocs.getStatus', {});
      assert.equal(status.ok, true);
      assert.equal(status.enabled, true);
      assert.equal(status.audit.personalDocs.configuredSources.length, 1);

      const toggled = await rpc.dispatch('personalDocs.setEnabled', { enabled: false });
      assert.equal(toggled.ok, true);
      assert.equal(toggled.enabled, false);

      const removed = await rpc.dispatch('personalDocs.removeSource', { path: note });
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, true);
    } finally {
      env.cleanup();
    }
  });
});
