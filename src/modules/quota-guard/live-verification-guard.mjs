/**
 * Quota Guard - 实机流程验证兜底门禁（Stop Hook）
 *
 * 目标：弥补 Antigravity / Gemini 修改代码后常止步于「构建/单测通过」却未从真实入口实机走通流程的短板。
 *
 * 护栏与防误伤机制：
 * 1. 仅顶层非自动化主会话生效（Swarm worker / 子代理 / 工作流子智能体 / 定时自动化均豁免）
 * 2. 零高频 PostToolUse 开销：仅在 Stop 阶段按需读取 transcript.jsonl 尾部（上限 2MB），只扫描本轮最新用户消息之后轨迹
 * 3. 精准过滤非业务源码写入：纯文档（.md/.txt）、图片/产物目录、锁文件与纯测试文件修改不触发拦截
 * 4. 高置信度命令分类：区分日常查询（忽略）、纯构建/静态检查/单测（不足以替代实机）与真实入口/E2E/接口/服务/浏览器实测（放行）
 * 5. 三重防死循环护栏：!continuationActive + executionNum === 0 + 按最后一次源码写入锚定的持久化去重键（同一批改动最多提醒 1 次）
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { getAntigravityRoot, isAutomationHookPayload } from '../../core/antigravity-db.mjs';
import { appendEvent } from '../../core/events.mjs';
import { unwrapJsonString } from '../../core/insights-contract.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './helpers.mjs';

const MAX_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_FULL_TRANSCRIPT_TAIL_BYTES = 6 * 1024 * 1024;

const DIRECT_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'patch_file',
  'apply_patch'
]);

const BATCH_EDIT_TOOLS = new Set([
  'mcp_agy-fast_fast_apply_edits',
  'fast_apply_edits',
  'mcp__agy-fast__fast_apply_edits'
]);

const SHELL_COMMAND_TOOLS = new Set([
  'run_command'
]);

const BATCH_CHECKS_TOOLS = new Set([
  'mcp_agy-fast_fast_run_checks',
  'fast_run_checks',
  'mcp__agy-fast__fast_run_checks'
]);

const DIRECT_LIVE_VERIFY_TOOLS = new Set([
  'webview_browser',
  'dev_server_start',
  'dev_server_logs',
  'mcp_tiangong_tiangong_dev_server_start',
  'mcp_tiangong_tiangong_dev_server_logs'
]);

const MCP_LIVE_TOOL_PATTERNS = [
  /^dev_server_(?:start|logs)$/i,
  /^(?:playwright|browser|chrome_devtools|puppeteer)/i,
  /^(?:app|screenshot|snapshot|click|type|scrape|powershell|waitfor)$/i
];

const IGNORED_DOC_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.log', '.csv', '.tsv',
  '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp',
  '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.lock'
]);

const IGNORED_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'composer.lock',
  'cargo.lock',
  'poetry.lock',
  'gemfile.lock',
  'license',
  'license.txt',
  'license.md',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.npmignore',
  '.editorconfig',
  '.prettierrc',
  'changelog.md',
  'readme.md'
]);

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.vue', '.svelte', '.astro', '.html', '.htm', '.css', '.scss', '.sass', '.less',
  '.py', '.pyw', '.cs', '.fs', '.vb', '.csproj', '.fsproj', '.sln',
  '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp',
  '.php', '.rb', '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.psd1', '.bat', '.cmd',
  '.sql', '.gd', '.lua', '.glsl', '.wgsl', '.hlsl', '.vert', '.frag',
  '.proto', '.graphql', '.gql', '.razor', '.cshtml', '.xaml', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.json', '.jsonc',
  '.dockerfile', '.tf', '.bicep', '.nix', '.zig', '.dart', '.swift', '.ex', '.exs'
]);

const CODE_BASENAMES = new Set([
  'dockerfile',
  'makefile',
  'cmakelists.txt',
  'justfile',
  'procfile',
  'rakefile',
  'gemfile'
]);

const IGNORED_SHELL_PROGRAMS = new Set([
  'git', 'gh', 'ls', 'dir', 'll', 'pwd', 'cd', 'set-location', 'sl', 'pushd', 'popd',
  'cat', 'type', 'head', 'tail', 'less', 'more', 'wc', 'sort', 'uniq', 'cut', 'awk', 'sed',
  'find', 'fd', 'rg', 'ripgrep', 'grep', 'select-string', 'get-content', 'gc',
  'get-childitem', 'gci', 'get-item', 'test-path', 'resolve-path', 'split-path', 'join-path',
  'mkdir', 'md', 'new-item', 'ni', 'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri',
  'mv', 'move', 'move-item', 'mi', 'cp', 'copy', 'copy-item', 'ci', 'xcopy', 'robocopy',
  'touch', 'echo', 'write-output', 'write-host', 'printf', 'which', 'where', 'get-command', 'gcm',
  'set', 'export', 'unset', 'env', 'printenv', 'true', 'false', 'clear', 'cls',
  'sleep', 'start-sleep', 'chmod', 'chown', 'ln', 'tar', 'zip', 'unzip',
  'compress-archive', 'expand-archive', 'stat', 'file', 'tree', 'diff', 'fc', 'comp',
  'certutil', 'shasum', 'sha256sum', 'md5sum', 'get-filehash'
]);

const E2E_OR_LIVE_RE = /\b(?:playwright|cypress|puppeteer|selenium|webdriver|wdio|k6|locust|artillery|newman|hurl)\b|\b(?:e2e|end[-_]?to[-_]?end|integration|smoke|acceptance)\b/i;

const NETWORK_OR_LIVE_CMD_RE = /^(?:curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest|http|grpcurl|websocat|nc|ncat)\b|^docker(?:\s+compose)?\s+(?:up|run|exec)\b/i;

function parseToolArgsObject(raw) {
  const unwrapped = unwrapJsonString(raw);
  if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
    return unwrapped;
  }
  return {};
}

const TRUNCATED_SUFFIX_RE = /\r?\n<truncated \d+ bytes>\s*$/;

function unescapeTruncatedJsonStringPrefix(raw) {
  const cleaned = String(raw || '').replace(TRUNCATED_SUFFIX_RE, '');
  if (!cleaned.startsWith('"')) return cleaned;
  const body = cleaned.slice(1);
  return body
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function unwrapString(val) {
  if (val === null || val === undefined) return '';
  const unwrapped = unwrapJsonString(val);
  if (typeof unwrapped === 'string') {
    if (TRUNCATED_SUFFIX_RE.test(unwrapped)) {
      return unescapeTruncatedJsonStringPrefix(unwrapped);
    }
    return unwrapped;
  }
  if (typeof val === 'string') {
    return TRUNCATED_SUFFIX_RE.test(val) ? unescapeTruncatedJsonStringPrefix(val) : val;
  }
  return '';
}

function unwrapBool(val) {
  const unwrapped = unwrapJsonString(val);
  if (typeof unwrapped === 'boolean') return unwrapped;
  if (typeof unwrapped === 'string') return unwrapped.trim().toLowerCase() === 'true';
  return false;
}

function unwrapArray(val) {
  const unwrapped = unwrapJsonString(val);
  return Array.isArray(unwrapped) ? unwrapped : [];
}

/**
 * 判定写入路径是否属于需要实机流程验证的「实质性业务代码/工程配置」
 * - 排除纯文档、图片、Artifact 脑区、锁文件、规划文件与纯测试文件
 */
export function isSubstantiveCodePath(rawPath) {
  const text = unwrapString(rawPath).trim().replace(/^['"]|['"]$/g, '');
  if (!text) return false;

  const normalized = text.replace(/\\/g, '/').replace(/:\d+(?:-\d+)?$/, '');
  const lower = normalized.toLowerCase();

  // 排除 Antigravity Artifact/Scratch 目录、系统临时目录、天工/Claude 交接与规划元数据
  if (/(?:^|\/)\.gemini\/antigravity\/brain\//.test(lower)) return false;
  if (/(?:^|\/)(?:appdata\/local\/temp|tmp|temp)\//.test(lower)) return false;
  if (/(?:^|\/)\.claude\/(?:execution-board\.md|relay-state\.json|plans\/)/.test(lower)) return false;
  if (/(?:^|\/)release\/release-notes-[^/]+\.md$/.test(lower)) return false;

  const base = basename(lower);
  if (!base) return false;
  if (IGNORED_BASENAMES.has(base)) return false;

  const ext = extname(base);
  if (ext && IGNORED_DOC_EXTS.has(ext)) return false;

  // 排除纯测试/夹具目录及测试文件本身（若仅修改测试，单测运行本身即等价于目标验证）
  if (/(?:^|\/)(?:test|tests|__tests__|__mocks__|spec|specs|fixtures)\//.test(lower)) return false;
  if (/\.(?:test|spec)\.[a-z0-9]+$/.test(base)) return false;
  if (/_test\.(?:go|py|rs|js|mjs|cjs|ts|tsx)$/.test(base)) return false;
  if (/^test_[^/]+\.py$/.test(base)) return false;

  if (CODE_BASENAMES.has(base)) return true;
  if (ext && CODE_EXTS.has(ext)) return true;

  return false;
}

/**
 * 按引号外命令分隔符（&& / || / ; / 换行）拆分复合命令行（保留管道 | 作为同段）
 */
function splitShellSegments(commandText) {
  const src = String(commandText || '');
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * 按引号外单管道符 | 拆分同一命令段内的流水线阶段
 */
function splitPipelineStages(segment) {
  const src = String(segment || '');
  const stages = [];
  let cur = '';
  let quote = '';

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '|' && src[i + 1] !== '|' && src[i - 1] !== '|') {
      if (cur.trim()) stages.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

function stripLeadingShellPrefixes(segment) {
  let rest = String(segment || '').trim();
  for (let i = 0; i < 8; i += 1) {
    if (rest.startsWith('&') && !rest.startsWith('&&')) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    const pwshEnv = /^\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z0-9_]+)?\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;]+)\s+/i.exec(rest);
    if (pwshEnv) {
      rest = rest.slice(pwshEnv[0].length).trimStart();
      continue;
    }
    const unixEnv = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/.exec(rest);
    if (unixEnv) {
      rest = rest.slice(unixEnv[0].length).trimStart();
      continue;
    }
    const wrapper = /^(?:env|time|command|nice|nohup|timeout\s+\S+)\s+/i.exec(rest);
    if (wrapper) {
      rest = rest.slice(wrapper[0].length).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

function extractFirstProgram(stage) {
  const cleaned = stripLeadingShellPrefixes(stage);
  if (!cleaned) return { program: '', rest: '', cleaned: '' };
  const match = /^("([^"]+)"|'([^']+)'|([^\s]+))(?:\s+([\s\S]*))?$/.exec(cleaned);
  if (!match) return { program: '', rest: '', cleaned };
  const rawToken = match[2] || match[3] || match[4] || '';
  const sepIdx = Math.max(rawToken.lastIndexOf('/'), rawToken.lastIndexOf('\\'));
  const base = (sepIdx >= 0 ? rawToken.slice(sepIdx + 1) : rawToken)
    .replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '')
    .toLowerCase();
  return {
    program: base,
    rest: String(match[5] || '').trim(),
    cleaned
  };
}

function unwrapWrappedShellCommand(program, rest) {
  if (program === 'cmd') {
    const m = /^\/[ck]\s+([\s\S]+)$/i.exec(rest);
    if (m) return m[1].trim().replace(/^["']([\s\S]*)["']$/, '$1').trim();
  }
  if (program === 'sh' || program === 'bash' || program === 'zsh') {
    const m = /^(?:-[a-z]*c|-c)\s+([\s\S]+)$/i.exec(rest);
    if (m) return m[1].trim().replace(/^["']([\s\S]*)["']$/, '$1').trim();
  }
  if (program === 'pwsh' || program === 'powershell') {
    const m = /(?:^|\s)(?:-Command|-c)\s+([\s\S]+)$/i.exec(rest);
    if (m) return m[1].trim().replace(/^["']([\s\S]*)["']$/, '$1').trim();
  }
  return '';
}

function classifySingleStage(stage, depth = 0) {
  const { program, rest, cleaned } = extractFirstProgram(stage);
  if (!program) return 'ignored';

  // 0. 剥离单层 shell 壳包装（如 cmd /c "npm test"、pwsh -Command "npm run build"、bash -c "pytest"）
  if (depth < 2) {
    const inner = unwrapWrappedShellCommand(program, rest);
    if (inner) {
      return classifyShellCommand(inner, depth + 1);
    }
  }

  // 1. 日常版本管理、文件查看与非验证命令优先忽略（防止 git diff live-e2e 等误判为实机验证）
  if (IGNORED_SHELL_PROGRAMS.has(program)) {
    return 'ignored';
  }

  // 2. 仅查版本直接忽略
  if (/^(?:-v|-V|--version|--info|version)$/.test(rest)) {
    return 'ignored';
  }

  // 3. 显式网络请求、接口探测或容器实跑 -> 实机验证
  if (NETWORK_OR_LIVE_CMD_RE.test(cleaned)) {
    return 'live';
  }

  // 4. 显式 E2E / 集成 / 冒烟 / 浏览器测试框架 -> 优先于单测规则升格为实机流程验证
  if (E2E_OR_LIVE_RE.test(cleaned)) {
    return 'live';
  }

  // 5. 包管理器（安装/查询忽略，build/lint/test 归 build_or_unit，其余自定义运行归 live）
  if (/^(?:npm|pnpm|yarn|bun)$/.test(program)) {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|outdated|audit|ls|list|view|info|pack|publish|whoami|config|cache|why|dedupe|prune|-v|--version)$/.test(sub)) {
      return 'ignored';
    }
    if (sub === 'test' || sub === 't') {
      return 'build_or_unit';
    }
    if (sub === 'run') {
      const scriptName = (rest.split(/\s+/)[1] || '').toLowerCase();
      if (/^(?:test|test:unit|unit|build|build:[a-z0-9:_-]+|compile|lint|lint:[a-z0-9:_-]+|typecheck|type-check|check|format|fmt|verify:types|clean)$/.test(scriptName)) {
        return 'build_or_unit';
      }
      return 'live';
    }
    if (/^(?:build|compile|lint|typecheck|type-check|check|format|fmt)$/.test(sub)) {
      return 'build_or_unit';
    }
    if (sub === 'exec' || sub === 'dlx') {
      return classifySingleStage(rest.slice(sub.length).trim());
    }
    return 'live';
  }

  if (/^(?:npx|bunx)$/.test(program)) {
    const forwarded = rest.replace(/^(?:-y|--yes|-p\s+\S+|--package(?:=\S+|\s+\S+))\s+/i, '').trim();
    return classifySingleStage(forwarded);
  }

  if (/^(?:pip|pip3|uv|poetry)$/.test(program)) {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:install|uninstall|list|show|freeze|sync|add|remove|lock|pip|--version|-v)$/.test(sub)) {
      return 'ignored';
    }
    if (sub === 'run') {
      return classifySingleStage(rest.slice(sub.length).trim());
    }
  }

  if (program === 'dotnet') {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:restore|add|remove|list|nuget|--version|--info)$/.test(sub)) {
      return 'ignored';
    }
    if (/^(?:build|test|format|clean|pack|publish)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  if (program === 'cargo') {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:fetch|update|add|remove|tree|metadata|--version)$/.test(sub)) {
      return 'ignored';
    }
    if (/^(?:build|check|test|clippy|fmt|doc|clean)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  if (program === 'go') {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:mod|get|version|env|list)$/.test(sub)) {
      return 'ignored';
    }
    if (/^(?:build|test|vet|fmt|generate)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  // 5. Node 纯单测/语法检查/纯构建脚本 -> build_or_unit；其余（真实入口 CLI / node -e 实测等）-> live
  if (program === 'node') {
    if (/(?:^|\s)(?:--test|--check|-c)(?:\s|$)/.test(rest)) {
      return 'build_or_unit';
    }
    if (/^["']?(?:\.[\\/])?scripts[\\/]build(?:[-_.a-z0-9]*)?\.[cm]?js["']?(?:\s|$)/i.test(rest)) {
      return 'build_or_unit';
    }
    return 'live';
  }

  // 6. Python 纯测试/静态检查模块 -> build_or_unit；其余运行脚本 -> live
  if (/^(?:python|python3|py)$/.test(program)) {
    const modMatch = /(?:^|\s)-m\s+([a-z0-9_.-]+)/i.exec(rest);
    if (modMatch) {
      const modName = modMatch[1].toLowerCase();
      if (/^(?:pytest|unittest|mypy|ruff|flake8|pylint|black|isort|py_compile|compileall|build|pip)$/.test(modName)) {
        return modName === 'pip' ? 'ignored' : 'build_or_unit';
      }
    }
    return 'live';
  }

  // 7. 独立构建/Lint/类型检查/单测工具
  if (/^(?:tsc|vue-tsc|eslint|oxlint|biome|prettier|stylelint|vitest|jest|mocha|ava|tap|uvu|c8|nyc|esbuild|rollup|webpack|tsup|swc|parcel|msbuild|pytest|mypy|ruff|flake8|pylint|black|isort|pyright|basedpyright|bandit|tox|nox|cmake|ninja|gcc|g\+\+|clang|clang\+\+|javac)$/.test(program)) {
    return 'build_or_unit';
  }
  if (/^(?:vite|next|nuxt|astro|turbo|nx)$/.test(program)) {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() || '';
    if (/^(?:build|test|lint|typecheck|check|sync)$/.test(sub)) {
      return 'build_or_unit';
    }
    return 'live';
  }
  if (/^(?:mvn|mvnw|gradle|gradlew)$/.test(program)) {
    if (/\b(?:bootrun|run)\b/i.test(rest)) return 'live';
    return 'build_or_unit';
  }

  return 'live';
}

/**
 * 分类整条命令行：
 * - 'live'：包含真实入口运行、接口实测、E2E/集成/冒烟测试或自定义实跑脚本
 * - 'build_or_unit'：仅包含构建、静态检查、Lint 或单元测试
 * - 'ignored'：仅包含 git / 列目录 / 看文件 / 装依赖等日常非验证命令
 */
export function classifyShellCommand(commandText, depth = 0) {
  const segments = splitShellSegments(commandText);
  if (segments.length === 0) return 'ignored';

  let sawBuildOrUnit = false;
  for (const seg of segments) {
    const stages = splitPipelineStages(seg);
    let segKind = 'ignored';
    for (let i = 0; i < stages.length; i += 1) {
      const kind = classifySingleStage(stages[i], depth);
      if (kind === 'live') {
        segKind = 'live';
        break;
      }
      if (kind === 'build_or_unit') {
        segKind = 'build_or_unit';
      }
    }
    if (segKind === 'live') return 'live';
    if (segKind === 'build_or_unit') sawBuildOrUnit = true;
  }

  return sawBuildOrUnit ? 'build_or_unit' : 'ignored';
}

function resolveTranscriptPath(payload, { appDataDir } = {}) {
  const direct = String(payload?.transcriptPath || '').trim();
  if (direct && existsSync(direct)) return direct;

  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return '';

  const fallback = join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  return existsSync(fallback) ? fallback : '';
}

function readTranscriptTailEntries(filePath, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  if (!filePath || !existsSync(filePath)) return [];
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return [];
  }
  const size = Number(st.size || 0);
  if (size <= 0) return [];

  let text = '';
  if (size <= maxBytes) {
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }
  } else {
    let fd = null;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(maxBytes);
      const readLen = readSync(fd, buf, 0, maxBytes, size - maxBytes);
      const raw = buf.subarray(0, readLen).toString('utf8');
      const firstNl = raw.indexOf('\n');
      text = firstNl >= 0 ? raw.slice(firstNl + 1) : '';
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* noop */ }
      }
    }
  }

  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') entries.push(obj);
    } catch {
      // 跳过残缺或非 JSON 行
    }
  }
  return entries;
}

/**
 * 若当前轮中存在 tool_calls 被 compact 版 transcript.jsonl 截断的 PLANNER_RESPONSE，
 * 按需从同目录 transcript_full.jsonl 尾部按 step_index 精准补全，还原完整参数。
 */
function hydrateTruncatedTurnEntries(entries, transcriptPath) {
  if (!Array.isArray(entries) || entries.length === 0 || !transcriptPath) return entries;

  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }
  const startIdx = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
  const neededSteps = new Set();
  for (let i = startIdx; i < entries.length; i += 1) {
    const e = entries[i];
    if (
      String(e?.type || '').toUpperCase() === 'PLANNER_RESPONSE' &&
      Array.isArray(e.truncated_fields) &&
      e.truncated_fields.includes('tool_calls') &&
      Number.isFinite(Number(e.step_index))
    ) {
      neededSteps.add(Number(e.step_index));
    }
  }
  if (neededSteps.size === 0) return entries;

  const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
  if (fullPath === transcriptPath || !existsSync(fullPath)) return entries;

  const fullEntries = readTranscriptTailEntries(fullPath, MAX_FULL_TRANSCRIPT_TAIL_BYTES);
  if (fullEntries.length === 0) return entries;

  const fullByStep = new Map();
  for (const fe of fullEntries) {
    const stepIdx = Number(fe?.step_index);
    if (Number.isFinite(stepIdx) && neededSteps.has(stepIdx)) {
      fullByStep.set(stepIdx, fe);
    }
  }
  if (fullByStep.size === 0) return entries;

  return entries.map((e, idx) => {
    if (idx < startIdx) return e;
    const stepIdx = Number(e?.step_index);
    return Number.isFinite(stepIdx) && fullByStep.has(stepIdx) ? fullByStep.get(stepIdx) : e;
  });
}

function extractPathsFromTruncatedEdits(rawEdits, cwd) {
  if (typeof rawEdits !== 'string' || !rawEdits) return [];
  const out = [];
  const re = /"path"\s*:\s*"((?:\\.|[^"\\])+)"/g;
  let m;
  while ((m = re.exec(rawEdits)) !== null) {
    try {
      const p = JSON.parse(`"${m[1]}"`);
      if (p) out.push(cwd && !/^[A-Za-z]:[\\/]|^\//.test(p) ? `${cwd}/${p}` : p);
    } catch {
      // 忽略异常转义片段
    }
  }
  return out;
}

function extractAppliedEditPathsFromGeneric(content) {
  if (typeof content !== 'string' || !content.includes('Applied edits to ')) return [];
  const out = [];
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const m = /^-\s+([^:\r\n]+?):\s+(?:updated|created|overwritten)\b/i.exec(line.trim());
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

function compactCommandLabel(cmd) {
  const oneLine = String(cmd || '').replace(/\s+/g, ' ').trim();
  return oneLine.length > 72 ? `${oneLine.slice(0, 69)}...` : oneLine;
}

function extractActionsFromToolCall(toolName, rawArgs) {
  const lower = String(toolName || '').trim().toLowerCase();
  const args = parseToolArgsObject(rawArgs);
  const actions = [];

  if (DIRECT_WRITE_TOOLS.has(lower)) {
    const p = unwrapString(
      args.Path ?? args.path ?? args.TargetFile ?? args.AbsolutePath ?? args.file_path ?? args.filePath
    );
    if (p) actions.push({ type: 'write', path: p });
    return actions;
  }

  if (BATCH_EDIT_TOOLS.has(lower)) {
    let sawEditPath = false;
    const isDry = unwrapBool(args.dryRun);
    if (!isDry) {
      const cwd = unwrapString(args.cwd);
      const edits = unwrapArray(args.edits);
      if (edits.length > 0) {
        for (const item of edits) {
          if (!item || typeof item !== 'object') continue;
          const p = unwrapString(item.path ?? item.Path ?? item.filePath);
          if (p) {
            sawEditPath = true;
            actions.push({ type: 'write', path: cwd && !/^[A-Za-z]:[\\/]|^\//.test(p) ? `${cwd}/${p}` : p });
          }
        }
      } else if (typeof args.edits === 'string' && args.edits.trim()) {
        for (const p of extractPathsFromTruncatedEdits(args.edits, cwd)) {
          sawEditPath = true;
          actions.push({ type: 'write', path: p });
        }
        if (!sawEditPath) {
          actions.push({ type: 'truncated_batch_edit' });
        }
      }
    }
    const verifyCmd = unwrapString(args.verify);
    if (verifyCmd) {
      actions.push({ type: 'command', command: verifyCmd });
    }
    return actions;
  }

  if (SHELL_COMMAND_TOOLS.has(lower)) {
    const cmd = unwrapString(args.CommandLine ?? args.command ?? args.cmd);
    if (cmd) actions.push({ type: 'command', command: cmd });
    return actions;
  }

  if (BATCH_CHECKS_TOOLS.has(lower)) {
    const commands = unwrapArray(args.commands);
    for (const item of commands) {
      const cmd = typeof item === 'string'
        ? unwrapString(item)
        : unwrapString(item?.command ?? item?.CommandLine ?? item?.cmd);
      if (cmd) actions.push({ type: 'command', command: cmd });
    }
    return actions;
  }

  if (DIRECT_LIVE_VERIFY_TOOLS.has(lower) || /^(?:browser_|mcp_.*(?:playwright|chrome_devtools|puppeteer|browser))/i.test(lower)) {
    actions.push({ type: 'live_tool', label: toolName });
    return actions;
  }

  if (lower === 'invoke_subagent') {
    const subType = unwrapString(args.TypeName ?? args.typeName).toLowerCase();
    if (subType === 'browser') {
      actions.push({ type: 'live_tool', label: 'browser 子代理' });
    }
    return actions;
  }

  if (lower === 'call_mcp_tool') {
    const innerTool = unwrapString(args.ToolName ?? args.toolName);
    const innerServer = unwrapString(args.ServerName ?? args.serverName).toLowerCase();
    const innerArgs = parseToolArgsObject(args.Arguments ?? args.arguments);

    if (/^(?:fast_)?apply_edits$/i.test(innerTool)) {
      if (!unwrapBool(innerArgs.dryRun)) {
        const cwd = unwrapString(innerArgs.cwd);
        for (const item of unwrapArray(innerArgs.edits)) {
          const p = unwrapString(item?.path ?? item?.Path);
          if (p) actions.push({ type: 'write', path: cwd && !/^[A-Za-z]:[\\/]|^\//.test(p) ? `${cwd}/${p}` : p });
        }
      }
      const verifyCmd = unwrapString(innerArgs.verify);
      if (verifyCmd) actions.push({ type: 'command', command: verifyCmd });
      return actions;
    }

    if (/^(?:fast_)?run_checks$/i.test(innerTool)) {
      for (const item of unwrapArray(innerArgs.commands)) {
        const cmd = typeof item === 'string' ? unwrapString(item) : unwrapString(item?.command);
        if (cmd) actions.push({ type: 'command', command: cmd });
      }
      return actions;
    }

    if (
      MCP_LIVE_TOOL_PATTERNS.some((re) => re.test(innerTool)) ||
      /(?:playwright|chrome-devtools|puppeteer|windows-mcp)/i.test(innerServer)
    ) {
      actions.push({ type: 'live_tool', label: `${innerServer || 'mcp'}:${innerTool}` });
    }
  }

  return actions;
}

/**
 * 分析当前轮 transcript 轨迹，判断是否修改了实质性业务源码以及之后是否完成实机流程验证
 */
export function analyzeCurrentTurnVerification(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const typeUpper = String(list[i]?.type || '').toUpperCase();
    if (typeUpper === 'USER_INPUT') {
      lastUserIdx = i;
      break;
    }
  }

  const turnEntries = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;

  let seq = 0;
  let lastSubstantiveWrite = null;
  const substantiveFiles = [];
  const substantiveFileSet = new Set();

  let hasBuildOrUnitAfterWrite = false;
  let hasLiveAfterWrite = false;
  const buildOrUnitSamples = [];
  const liveSamples = [];
  let pendingTruncatedBatchEdits = 0;

  for (let i = 0; i < turnEntries.length; i += 1) {
    const entry = turnEntries[i];
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase();
    const stepIndex = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;

    // 兜底：仅当上一条 apply_edits 的 edits 参数被截断且未能解析出路径时，
    // 从紧随其后的 GENERIC 返回摘要（Applied edits to N file(s): - <path>: updated）补齐修改文件，
    // 避免覆盖已完整解析的 apply_edits(verify: ...) 实机验证结果。
    if (
      pendingTruncatedBatchEdits > 0 &&
      typeUpper === 'GENERIC' &&
      typeof entry.content === 'string' &&
      entry.content.includes('Applied edits to ')
    ) {
      pendingTruncatedBatchEdits -= 1;
      const genericPaths = extractAppliedEditPathsFromGeneric(entry.content);
      for (const p of genericPaths) {
        if (isSubstantiveCodePath(p)) {
          seq += 1;
          lastSubstantiveWrite = { stepIndex, seq };
          const base = basename(p.replace(/\\/g, '/'));
          if (base && !substantiveFileSet.has(base)) {
            substantiveFileSet.add(base);
            if (substantiveFiles.length < 5) substantiveFiles.push(base);
          }
          hasBuildOrUnitAfterWrite = false;
          hasLiveAfterWrite = false;
          buildOrUnitSamples.length = 0;
          liveSamples.length = 0;
        }
      }
      continue;
    }

    if (typeUpper !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;

    for (let j = 0; j < entry.tool_calls.length; j += 1) {
      const tc = entry.tool_calls[j];
      if (!tc || typeof tc !== 'object' || !tc.name) continue;
      const actions = extractActionsFromToolCall(tc.name, tc.args ?? tc.arguments ?? tc.input);
      for (const act of actions) {
        seq += 1;
        if (act.type === 'truncated_batch_edit') {
          pendingTruncatedBatchEdits += 1;
          continue;
        }
        if (act.type === 'write') {
          if (isSubstantiveCodePath(act.path)) {
            lastSubstantiveWrite = { stepIndex, seq };
            const base = basename(act.path.replace(/\\/g, '/'));
            if (base && !substantiveFileSet.has(base)) {
              substantiveFileSet.add(base);
              if (substantiveFiles.length < 5) substantiveFiles.push(base);
            }
            // 新写入业务源码后，此前验证作废，须以最新代码之后的验证为准
            hasBuildOrUnitAfterWrite = false;
            hasLiveAfterWrite = false;
            buildOrUnitSamples.length = 0;
            liveSamples.length = 0;
          }
          continue;
        }

        if (!lastSubstantiveWrite) continue;

        if (act.type === 'live_tool') {
          hasLiveAfterWrite = true;
          if (liveSamples.length < 3 && !liveSamples.includes(act.label)) liveSamples.push(act.label);
        } else if (act.type === 'command') {
          const kind = classifyShellCommand(act.command);
          if (kind === 'live') {
            hasLiveAfterWrite = true;
            const label = compactCommandLabel(act.command);
            if (liveSamples.length < 3 && !liveSamples.includes(label)) liveSamples.push(label);
          } else if (kind === 'build_or_unit') {
            hasBuildOrUnitAfterWrite = true;
            const label = compactCommandLabel(act.command);
            if (buildOrUnitSamples.length < 3 && !buildOrUnitSamples.includes(label)) buildOrUnitSamples.push(label);
          }
        }
      }
    }
  }

  return {
    hasSubstantiveWrite: Boolean(lastSubstantiveWrite),
    writeAnchor: lastSubstantiveWrite ? `${lastSubstantiveWrite.stepIndex}_${lastSubstantiveWrite.seq}` : '',
    substantiveFiles,
    hasBuildOrUnitAfterWrite,
    hasLiveAfterWrite,
    buildOrUnitSamples,
    liveSamples
  };
}

function buildStopLiveVerifyReason(analysis) {
  const fileText = analysis.substantiveFiles.length > 0
    ? analysis.substantiveFiles.join('、')
    : '项目源码';

  if (analysis.hasBuildOrUnitAfterWrite) {
    const sampleText = analysis.buildOrUnitSamples.length > 0
      ? `（如 ${analysis.buildOrUnitSamples.join('；')}）`
      : '';
    return [
      `【天工实机验证门禁】检测到本轮修改了实质源码（${fileText}），但最后一次改动后仅执行了构建/静态检查/单元测试${sampleText}，尚未见真实入口的实机流程验证记录。`,
      '单测与构建通过只能验证局部假设，无法保证真实链路已接通且产生预期效果。请从真实入口用贴近真实的数据或真实运行环境跑通完整流程，核对实际输出、状态变化或日志（本地服务优先使用 dev_server_* 或真实接口，前端页面可派 browser 子代理检查控制台与核心渲染并仅回传文字结论）。',
      '若确因环境或外部依赖受限无法实机运行，请向用户明确说明未验证边界（勿拿单测代替实机结论）后即可正常结束（或在消息中附带 #skip-verify）。'
    ].join('\n');
  }

  return [
    `【天工实机验证门禁】检测到本轮修改了实质源码（${fileText}），但最后一次改动后尚未运行任何构建测试或实机流程验证即准备收尾。`,
    '请先运行必要构建/测试，并从真实入口用贴近真实的数据走通完整流程，核对实际输出、状态变化或日志确认生效；若确因环境受限无法实机运行，请向用户明确说明未验证边界后即可正常结束（或在消息中附带 #skip-verify）。'
  ].join('\n');
}

/**
 * Stop 实机流程验证防偷懒兜底门禁评估入口
 */
export function evaluateLiveVerificationStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, now = Date.now() } = ctx;
  const lv = settings?.modules?.quotaGuard?.liveVerification;
  if (!lv || lv.enabled === false || lv.stopGateEnabled === false) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-verify')) return null;

  // 定时自动化无人值守会话豁免，避免后台定时任务被强拉续跑
  const hierarchy = typeof getHierarchy === 'function' ? getHierarchy() : null;
  if (hierarchy?.self?.isChild) return null;
  if (hierarchy?.self?.isAutomation || isAutomationHookPayload(payload)) return null;

  const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
  if (!transcriptPath) return null;

  const rawEntries = readTranscriptTailEntries(transcriptPath);
  if (rawEntries.length === 0) return null;

  const entries = hydrateTruncatedTurnEntries(rawEntries, transcriptPath);
  const analysis = analyzeCurrentTurnVerification(entries);
  if (!analysis.hasSubstantiveWrite || analysis.hasLiveAfterWrite) {
    return null;
  }

  // 三重防死循环护栏（第 3 重）：按最后一次源码写入位置持久化去重，同一批改动最多拦截 1 次
  const dedupeKey = `${conversationId}::stopLiveVerifyGate::${analysis.writeAnchor}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) {
    return null;
  }

  markStateKey(dedupeKey, {
    writeAnchor: analysis.writeAnchor,
    files: analysis.substantiveFiles,
    hasBuildOrUnitAfterWrite: analysis.hasBuildOrUnitAfterWrite
  }, { dataDir, now });

  const modeSummary = analysis.hasBuildOrUnitAfterWrite
    ? '仅跑构建/单测，缺少真实入口实机验证'
    : '修改源码后未见运行与实机验证';

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'stop_require_live_verification',
    action: 'continue',
    conversationId,
    target: `${analysis.substantiveFiles.join(', ') || '源码变更'}`,
    reason: `${modeSummary}，已触发一次实机验证兜底提醒`
  }, { dataDir });

  return {
    decision: 'continue',
    reason: buildStopLiveVerifyReason(analysis)
  };
}
