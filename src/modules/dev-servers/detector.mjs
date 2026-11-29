/**
 * 多生态本地开发服务器自动探测器（纯只读、Fail-Open）
 * 支持：Node/前端、.NET、Python、Docker Compose
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { normalizeWorkspaceRoot, validateServerConfig } from './config.mjs';

const MAX_SCAN_DIRS = 40;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'bin',
  'obj',
  '.claude',
  '.tmp',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target'
]);
const PRIORITY_SUBDIRS = ['frontend', 'backend', 'web', 'client', 'server'];
const MONOREPO_PARENTS = new Set(['apps', 'packages', 'src']);
const NODE_SCRIPT_ORDER = ['dev', 'start', 'serve', 'preview'];
const COMPOSE_FILES = ['compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'];

function readTextSafe(filePath, maxBytes = 65536) {
  try {
    if (!existsSync(filePath)) return null;
    const buf = readFileSync(filePath);
    return buf.subarray(0, maxBytes).toString('utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  const text = readTextSafe(filePath, 262144);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readDirSafe(dirPath) {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function sanitizeCandidateName(rawName, fallback = 'server') {
  const cleaned = String(rawName || '')
    .replace(/[\x00-\x1f\x7f]/g, '-')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 64);
}

function collectCandidateDirs(rootDir) {
  const result = [rootDir];
  const seen = new Set([rootDir]);

  const addDir = (dirPath) => {
    if (result.length >= MAX_SCAN_DIRS || seen.has(dirPath)) return;
    seen.add(dirPath);
    result.push(dirPath);
  };

  const rootEntries = readDirSafe(rootDir)
    .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.'))
    .map((entry) => entry.name);

  const rootDirSet = new Set(rootEntries);
  for (const name of PRIORITY_SUBDIRS) {
    if (rootDirSet.has(name)) {
      addDir(join(rootDir, name));
    }
  }

  for (const parentName of ['apps', 'packages', 'src']) {
    if (!rootDirSet.has(parentName)) continue;
    const parentPath = join(rootDir, parentName);
    addDir(parentPath);
    const children = readDirSafe(parentPath)
      .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    for (const child of children) {
      addDir(join(parentPath, child));
    }
  }

  for (const name of rootEntries.sort()) {
    if (!MONOREPO_PARENTS.has(name)) {
      addDir(join(rootDir, name));
    }
  }

  return result;
}

function detectNodePackageManager(dir, rootDir) {
  const dirsToCheck = dir === rootDir ? [dir] : [dir, rootDir];
  for (const targetDir of dirsToCheck) {
    if (existsSync(join(targetDir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(targetDir, 'bun.lockb')) || existsSync(join(targetDir, 'bun.lock'))) return 'bun';
    if (existsSync(join(targetDir, 'yarn.lock'))) return 'yarn';
    if (existsSync(join(targetDir, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

function parseExplicitPortFromScript(scriptText) {
  const patterns = [
    /--port[=\s]+(\d{1,5})\b/,
    /(?:^|\s)-p\s+(\d{1,5})\b/,
    /\bPORT=(\d{1,5})\b/
  ];
  for (const regex of patterns) {
    const match = scriptText.match(regex);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return port;
      }
    }
  }
  return null;
}

function inferNodeFrameworkAndPort(scriptName, scriptText, pkg) {
  const deps = {
    ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
    ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {})
  };
  const explicitPort = parseExplicitPortFromScript(scriptText);
  const lower = scriptText.toLowerCase();

  let framework = 'node';
  let defaultPort = null;

  if (/\bvite\b/.test(lower) || 'vite' in deps) {
    framework = 'vite';
    defaultPort = scriptName === 'preview' && /\bvite\s+preview\b/.test(lower) ? 4173 : 5173;
  } else if (/\bastro\b/.test(lower) || 'astro' in deps) {
    framework = 'astro';
    defaultPort = 4321;
  } else if (/\bng\s+serve\b/.test(lower) || '@angular/cli' in deps || '@angular/core' in deps) {
    framework = 'angular';
    defaultPort = 4200;
  } else if (/\bnext\b/.test(lower) || 'next' in deps) {
    framework = 'nextjs';
    defaultPort = 3000;
  } else if (/\bnuxt\b|\bnuxi\b/.test(lower) || 'nuxt' in deps) {
    framework = 'nuxt';
    defaultPort = 3000;
  } else if (/\breact-scripts\b/.test(lower) || 'react-scripts' in deps) {
    framework = 'cra';
    defaultPort = 3000;
  } else if (/\bwebpack\b/.test(lower) || 'webpack' in deps || 'webpack-dev-server' in deps) {
    framework = 'webpack';
    defaultPort = 8080;
  }

  return {
    framework,
    port: explicitPort ?? defaultPort
  };
}

function detectNodeInDir(dir, rootDir, relCwd) {
  const pkg = readJsonSafe(join(dir, 'package.json'));
  if (!pkg || !pkg.scripts || typeof pkg.scripts !== 'object' || Array.isArray(pkg.scripts)) {
    return null;
  }

  let matchedScript = '';
  let matchedScriptCmd = '';
  for (const scriptName of NODE_SCRIPT_ORDER) {
    const cmd = pkg.scripts[scriptName];
    if (typeof cmd === 'string' && cmd.trim()) {
      matchedScript = scriptName;
      matchedScriptCmd = cmd.trim();
      break;
    }
  }
  if (!matchedScript) return null;

  const pm = detectNodePackageManager(dir, rootDir);
  const { framework, port } = inferNodeFrameworkAndPort(matchedScript, matchedScriptCmd, pkg);

  let rawName = typeof pkg.name === 'string' ? pkg.name.trim() : '';
  if (rawName.startsWith('@') && rawName.includes('/')) {
    rawName = rawName.split('/').pop() || rawName;
  }
  const baseName = sanitizeCandidateName(rawName || (relCwd ? basename(dir) : 'web'), 'web');

  return {
    name: baseName,
    runtimeExecutable: pm,
    runtimeArgs: ['run', matchedScript],
    ...(relCwd ? { cwd: relCwd } : {}),
    port,
    autoPort: true,
    env: {},
    framework,
    reason: `检测到 ${pm} 项目与 package.json 的 ${matchedScript} 脚本（${framework}）`
  };
}

function extractPortFromApplicationUrl(applicationUrl) {
  if (typeof applicationUrl !== 'string' || !applicationUrl.trim()) return null;
  const patterns = [
    /http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})\b/i,
    /https:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})\b/i,
    /https?:\/\/[^;:\s]+:(\d{1,5})\b/i
  ];
  for (const regex of patterns) {
    const match = applicationUrl.match(regex);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return port;
      }
    }
  }
  return null;
}

function detectDotnetInDir(dir, relCwd) {
  const csprojFiles = readDirSafe(dir)
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.csproj'))
    .map((entry) => entry.name)
    .sort();
  if (csprojFiles.length === 0) return [];

  const launchSettings = readJsonSafe(join(dir, 'Properties', 'launchSettings.json'));
  const profiles = launchSettings?.profiles &&
    typeof launchSettings.profiles === 'object' &&
    !Array.isArray(launchSettings.profiles)
    ? Object.entries(launchSettings.profiles).filter(
      ([, prof]) => prof && typeof prof === 'object' && prof.commandName === 'Project'
    )
    : [];

  let selectedProfile = null;
  if (profiles.length > 0) {
    selectedProfile =
      profiles.find(([, prof]) => typeof prof.applicationUrl === 'string' && /http:\/\//i.test(prof.applicationUrl)) ||
      profiles[0];
  }

  const candidates = [];
  for (const csproj of csprojFiles) {
    const projBase = sanitizeCandidateName(csproj.replace(/\.csproj$/i, ''), 'dotnet');
    const multiProjectArgs = csprojFiles.length > 1 ? ['--project', csproj] : [];

    if (selectedProfile) {
      const [profileName, profile] = selectedProfile;
      const port = extractPortFromApplicationUrl(profile.applicationUrl);
      candidates.push({
        name: projBase,
        runtimeExecutable: 'dotnet',
        runtimeArgs: ['run', ...multiProjectArgs, '--launch-profile', profileName],
        ...(relCwd ? { cwd: relCwd } : {}),
        port,
        autoPort: true,
        env: {},
        framework: 'dotnet',
        reason: `检测到 ${csproj} 与 launchSettings.json 的 ${profileName} 配置`
      });
      continue;
    }

    const csprojText = readTextSafe(join(dir, csproj), 16384);
    if (csprojText && /Microsoft\.NET\.Sdk\.Web/i.test(csprojText)) {
      candidates.push({
        name: projBase,
        runtimeExecutable: 'dotnet',
        runtimeArgs: ['run', ...multiProjectArgs],
        ...(relCwd ? { cwd: relCwd } : {}),
        port: null,
        autoPort: true,
        env: {},
        framework: 'dotnet-web',
        reason: `检测到 Web SDK 项目文件 ${csproj}`
      });
    }
  }
  return candidates;
}

function detectPythonInDir(dir, relCwd) {
  const candidates = [];
  if (existsSync(join(dir, 'manage.py'))) {
    candidates.push({
      name: sanitizeCandidateName(relCwd ? basename(dir) : 'django', 'django'),
      runtimeExecutable: 'python',
      runtimeArgs: ['manage.py', 'runserver'],
      ...(relCwd ? { cwd: relCwd } : {}),
      port: 8000,
      autoPort: true,
      env: {},
      framework: 'django',
      reason: '检测到 Django manage.py 入口文件'
    });
    return candidates;
  }

  const pyprojectText = readTextSafe(join(dir, 'pyproject.toml')) || '';
  const reqText = readTextSafe(join(dir, 'requirements.txt')) || '';
  const depsText = `${pyprojectText}\n${reqText}`;
  if (!depsText.trim()) return candidates;

  if (/\bfastapi\b/i.test(depsText) && /\buvicorn\b/i.test(depsText)) {
    let appModule = '';
    if (existsSync(join(dir, 'main.py'))) {
      appModule = 'main:app';
    } else if (existsSync(join(dir, 'app', 'main.py'))) {
      appModule = 'app.main:app';
    }
    if (appModule) {
      candidates.push({
        name: sanitizeCandidateName(relCwd ? basename(dir) : 'fastapi', 'fastapi'),
        runtimeExecutable: 'uvicorn',
        runtimeArgs: [appModule, '--reload'],
        ...(relCwd ? { cwd: relCwd } : {}),
        port: 8000,
        autoPort: true,
        env: {},
        framework: 'fastapi',
        reason: `检测到 FastAPI + Uvicorn（${appModule}）`
      });
      return candidates;
    }
  }

  if (/\bflask\b/i.test(depsText)) {
    candidates.push({
      name: sanitizeCandidateName(relCwd ? basename(dir) : 'flask', 'flask'),
      runtimeExecutable: 'flask',
      runtimeArgs: ['run'],
      ...(relCwd ? { cwd: relCwd } : {}),
      port: 5000,
      autoPort: true,
      env: {},
      framework: 'flask',
      reason: '检测到 Flask Python 项目依赖'
    });
  }
  return candidates;
}

function detectComposeInDir(dir, relCwd) {
  for (const fileName of COMPOSE_FILES) {
    if (existsSync(join(dir, fileName))) {
      return {
        name: sanitizeCandidateName(relCwd ? `${basename(dir)}-compose` : 'compose', 'compose'),
        runtimeExecutable: 'docker',
        runtimeArgs: ['compose', 'up'],
        ...(relCwd ? { cwd: relCwd } : {}),
        port: null,
        autoPort: false,
        env: {},
        framework: 'docker-compose',
        reason: `检测到 ${fileName} 容器编排配置`
      };
    }
  }
  return null;
}

/**
 * 探测工作区下的本地开发服务器候选配置（不会写入磁盘）
 */
export function detectWorkspaceServers(workspaceRoot, options = {}) {
  const normalizedRoot = normalizeWorkspaceRoot(workspaceRoot);
  const existingNames = options?.existingNames instanceof Set
    ? options.existingNames
    : new Set(Array.isArray(options?.existingNames) ? options.existingNames : []);

  const dirs = collectCandidateDirs(normalizedRoot);
  const rawCandidates = [];

  for (const dir of dirs) {
    const rel = relative(normalizedRoot, dir).replace(/\\/g, '/');
    const relCwd = rel && rel !== '.' ? rel : '';

    const nodeItem = detectNodeInDir(dir, normalizedRoot, relCwd);
    if (nodeItem) rawCandidates.push(nodeItem);

    for (const dotnetItem of detectDotnetInDir(dir, relCwd)) {
      rawCandidates.push(dotnetItem);
    }

    for (const pyItem of detectPythonInDir(dir, relCwd)) {
      rawCandidates.push(pyItem);
    }

    const composeItem = detectComposeInDir(dir, relCwd);
    if (composeItem) rawCandidates.push(composeItem);
  }

  const seenNames = new Set();
  const results = [];

  for (const item of rawCandidates) {
    if (existingNames.has(item.name)) {
      continue;
    }

    let uniqueName = item.name;
    if (seenNames.has(uniqueName)) {
      let suffix = 2;
      while (true) {
        const candidateName = `${item.name.slice(0, 58)}-${suffix}`;
        if (!existingNames.has(candidateName) && !seenNames.has(candidateName)) {
          uniqueName = candidateName;
          break;
        }
        suffix += 1;
      }
    }

    try {
      const { framework, reason, ...configFields } = item;
      const validated = validateServerConfig({ ...configFields, name: uniqueName }, normalizedRoot);
      seenNames.add(validated.name);
      results.push({
        ...validated,
        detected: true,
        framework,
        reason
      });
    } catch {
      // Fail-Open 跳过无法通过校验的候选
    }
  }

  return results;
}
