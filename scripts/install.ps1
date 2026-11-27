param(
    [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\tiangong'),
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $SkipBuild) {
    Write-Host '[天工] 正在执行构建...'
    Push-Location $RepoRoot
    try {
        npm run build
        if ($LASTEXITCODE -ne 0) {
            throw "npm run build 失败，退出码：$LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

Write-Host "[天工] 正在部署至 $TargetDir ..."
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'assets') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'dist') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'rules') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir 'skills\handoff') | Out-Null

# 清理 Phase 0 遗留探针文件（若存在）
foreach ($legacy in @('probe-hook.mjs', 'probe-mcp.mjs')) {
    $legacyPath = Join-Path $TargetDir $legacy
    if (Test-Path $legacyPath) {
        Remove-Item -Force $legacyPath
    }
}

$files = @(
    @('plugin.json', 'plugin.json'),
    @('hooks.json', 'hooks.json'),
    @('mcp_config.json', 'mcp_config.json'),
    @('README.md', 'README.md'),
    @('assets\logo.svg', 'assets\logo.svg'),
    @('rules\AGENTS.md', 'rules\AGENTS.md'),
    @('skills\handoff\SKILL.md', 'skills\handoff\SKILL.md'),
    @('dist\hook-dispatch.mjs', 'dist\hook-dispatch.mjs'),
    @('dist\mcp-server.mjs', 'dist\mcp-server.mjs'),
    @('dist\app.html', 'dist\app.html')
)

foreach ($pair in $files) {
    $src = Join-Path $RepoRoot $pair[0]
    $dst = Join-Path $TargetDir $pair[1]
    if (-not (Test-Path $src)) {
        throw "缺少部署文件：$src"
    }
    Copy-Item -Force -Path $src -Destination $dst
}

# 若当前环境存在运行中的 Antigravity Language Server，尝试热刷新 MCP 服务
if ($env:ANTIGRAVITY_CSRF_TOKEN) {
    $lsAddr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { 'localhost:5387' }
    try {
        $headers = @{
            'Content-Type' = 'application/json'
            'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN
        }
        Invoke-RestMethod -Uri "http://$lsAddr/exa.language_server_pb.LanguageServerService/RefreshMcpServers" `
            -Method Post -Headers $headers -Body '{"serverName":"tiangong_tiangong"}' -TimeoutSec 5 | Out-Null
        Write-Host '[天工] 已通知 Antigravity 刷新 MCP 服务 tiangong_tiangong'
    } catch {
        Write-Warning "[天工] 刷新 MCP 服务失败（可稍后在 MCP 设置页手动刷新）：$($_.Exception.Message)"
    }
}

Write-Host '[天工] 部署完成。'
