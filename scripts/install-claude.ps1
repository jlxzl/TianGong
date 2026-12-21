<#
.SYNOPSIS
  天工（TianGong Guard）Claude 桌面端（内置 Claude Code 2.1.x）一键安装、更新与卸载脚本
.DESCRIPTION
  - Target=local（默认）：将 dist/targets/claude-plugin 部署为本地自包含市场（~/.tiangong/adapters/claude-marketplace），
    并调用 Claude 桌面端自带 claude.exe 原生注册安装 tiangong-guard@tiangong-local（零改写 ~/.claude/CLAUDE.md）。
  - Target=market：将编译产物同步至自建 Claude 插件市场仓库（<MarketRoot>/plugins/tiangong-guard）。
  - Uninstall：安全卸载插件并清理本地托管目录，不影响用户其他插件与设置。
#>
param(
  [ValidateSet('local', 'market')]
  [string]$Target = 'local',
  [string]$MarketRoot = '',
  [string]$TiangongHome = '',
  [string]$ClaudeExe = '',
  [string]$SourceDir = '',
  [switch]$SkipBuild,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$SourcePluginDir = if ($SourceDir) { $SourceDir } else { Join-Path $RepoRoot 'dist\targets\claude-plugin' }
$ResolvedTiangongHome = if ($TiangongHome) { $TiangongHome } elseif ($env:TIANGONG_HOME) { $env:TIANGONG_HOME } else { Join-Path $env:USERPROFILE '.tiangong' }
$LocalMarketplaceDir = Join-Path $ResolvedTiangongHome 'adapters\claude-marketplace'
$LocalMarketPluginDir = Join-Path $LocalMarketplaceDir 'plugins\tiangong-guard'
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Find-ClaudeExecutable([string]$ExplicitPath) {
  if ($ExplicitPath) {
    if (Test-Path $ExplicitPath) { return (Resolve-Path $ExplicitPath).Path }
    throw "指定的 Claude 可执行文件不存在：$ExplicitPath"
  }

  $candidates = @()
  $claude3pRoot = Join-Path $env:LOCALAPPDATA 'Claude-3p\claude-code'
  if (Test-Path $claude3pRoot) {
    $candidates += Get-ChildItem -Path $claude3pRoot -Recurse -Filter 'claude.exe' -ErrorAction SilentlyContinue
  }
  $anthropicRoot = Join-Path $env:LOCALAPPDATA 'AnthropicClaude'
  if (Test-Path $anthropicRoot) {
    $candidates += Get-ChildItem -Path $anthropicRoot -Recurse -Filter 'claude.exe' -ErrorAction SilentlyContinue
  }
  if ($candidates.Count -gt 0) {
    $latest = $candidates | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    return $latest.FullName
  }

  $inPath = Get-Command 'claude' -ErrorAction SilentlyContinue
  if ($inPath) { return $inPath.Source }
  return ''
}

function Invoke-NativeCommand([string]$ExePath, [string[]]$Arguments) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $ExePath @Arguments 2>&1
    $code = $LASTEXITCODE
    foreach ($line in @($output)) {
      if ($null -ne $line) { Write-Host ($line.ToString()) }
    }
    return [int]$code
  } finally {
    $ErrorActionPreference = $prev
  }
}

function Copy-DirectoryClean([string]$Src, [string]$Dst) {
  if (Test-Path $Dst) {
    Remove-Item -LiteralPath $Dst -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path $Dst | Out-Null
  Copy-Item -Path (Join-Path $Src '*') -Destination $Dst -Recurse -Force
}

if ($Uninstall) {
  $exe = Find-ClaudeExecutable $ClaudeExe
  if ($exe) {
    Write-Host "[tiangong-claude] 正在卸载 tiangong-guard@tiangong-local ..."
    [void](Invoke-NativeCommand $exe @('plugin', 'uninstall', 'tiangong-guard@tiangong-local'))
    [void](Invoke-NativeCommand $exe @('plugin', 'marketplace', 'remove', 'tiangong-local'))
  } else {
    Write-Warning '[tiangong-claude] 未找到 claude.exe，跳过注册表卸载，仅清理本地缓存目录。'
  }
  if (Test-Path $LocalMarketplaceDir) {
    Remove-Item -LiteralPath $LocalMarketplaceDir -Recurse -Force
  }
  Write-Host '[tiangong-claude] 已完成卸载与清理（未修改 ~/.claude/CLAUDE.md）。'
  exit 0
}

if (-not $SkipBuild) {
  Write-Host '[tiangong-claude] 正在构建跨宿主双端产物...'
  Push-Location $RepoRoot
  try {
    & node (Join-Path $RepoRoot 'scripts\build-targets.mjs')
    if ($LASTEXITCODE -ne 0) { throw "构建跨宿主产物失败（退出码 $LASTEXITCODE）" }
  } finally {
    Pop-Location
  }
}

if (-not (Test-Path (Join-Path $SourcePluginDir '.claude-plugin\plugin.json'))) {
  throw "未找到已构建的 Claude 插件目录：$SourcePluginDir（请先运行 npm run build:targets）"
}

$pluginMeta = Get-Content -LiteralPath (Join-Path $SourcePluginDir '.claude-plugin\plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json

if ($Target -eq 'market') {
  if (-not $MarketRoot) {
    throw '使用 -Target market 时必须传入 -MarketRoot <插件市场仓库根目录>'
  }
  $resolvedMarket = (Resolve-Path $MarketRoot).Path
  $dstPluginDir = Join-Path $resolvedMarket 'plugins\tiangong-guard'
  Copy-DirectoryClean $SourcePluginDir $dstPluginDir

  $marketManifestPath = Join-Path $resolvedMarket '.claude-plugin\marketplace.json'
  if (Test-Path $marketManifestPath) {
    $rawManifest = [System.IO.File]::ReadAllText($marketManifestPath, $Utf8NoBom).TrimStart([char]0xFEFF)
    $manifest = if ($rawManifest.Trim()) { $rawManifest | ConvertFrom-Json } else { $null }
    if ($null -eq $manifest) {
      $manifest = [PSCustomObject]@{ name = 'tiangong-market'; plugins = @() }
    }
    $pluginList = [System.Collections.Generic.List[object]]::new()
    if ($null -ne $manifest.PSObject.Properties['plugins'] -and $null -ne $manifest.plugins) {
      foreach ($p in @($manifest.plugins)) {
        if ($null -ne $p) { [void]$pluginList.Add($p) }
      }
    }
    $alreadyHas = $false
    foreach ($p in $pluginList) {
      if ($null -ne $p.PSObject.Properties['name'] -and $p.name -eq 'tiangong-guard') {
        $alreadyHas = $true
        break
      }
    }
    if (-not $alreadyHas) {
      $newEntry = [PSCustomObject]@{
        name        = 'tiangong-guard'
        source      = './plugins/tiangong-guard'
        description = $pluginMeta.description
      }
      [void]$pluginList.Add($newEntry)
      if ($null -ne $manifest.PSObject.Properties['plugins']) {
        $manifest.plugins = $pluginList.ToArray()
      } else {
        $manifest | Add-Member -NotePropertyName 'plugins' -NotePropertyValue ($pluginList.ToArray())
      }
      Write-Utf8NoBom $marketManifestPath (($manifest | ConvertTo-Json -Depth 10) + "`n")
      Write-Host "[tiangong-claude] 已向 $marketManifestPath 注册 tiangong-guard 条目。"
    }
  }
  Write-Host "[tiangong-claude] 已同步插件至市场目录：$dstPluginDir（请在市场仓库提交并刷新桌面端插件市场）。"
  exit 0
}

# Target = local：写入本地自包含市场并调用 Claude 桌面端内置引擎原生注册安装
Copy-DirectoryClean $SourcePluginDir $LocalMarketPluginDir

$localMarketManifest = [ordered]@{
  name        = 'tiangong-local'
  description = '天工（TianGong Guard）本地跨宿主质量与工艺插件源'
  owner       = [ordered]@{ name = 'TianGong' }
  plugins     = @(
    [ordered]@{
      name        = 'tiangong-guard'
      source      = './plugins/tiangong-guard'
      description = $pluginMeta.description
    }
  )
}
Write-Utf8NoBom (Join-Path $LocalMarketplaceDir '.claude-plugin\marketplace.json') (($localMarketManifest | ConvertTo-Json -Depth 10) + "`n")

$exe = Find-ClaudeExecutable $ClaudeExe
if (-not $exe) {
  Write-Warning "[tiangong-claude] 已部署自包含插件至 $LocalMarketPluginDir，但未自动发现 claude.exe；请手动通过 Claude 桌面端加载该插件。"
  exit 0
}

Write-Host "[tiangong-claude] 正在校验插件清单（$exe）..."
$valCode = Invoke-NativeCommand $exe @('plugin', 'validate', $LocalMarketPluginDir)
if ($valCode -ne 0) { throw "Claude 插件清单校验失败（退出码 $valCode）" }

Write-Host '[tiangong-claude] 正在注册本地插件市场 tiangong-local...'
$addCode = Invoke-NativeCommand $exe @('plugin', 'marketplace', 'add', $LocalMarketplaceDir)
if ($addCode -ne 0) {
  $updMktCode = Invoke-NativeCommand $exe @('plugin', 'marketplace', 'update', 'tiangong-local')
  if ($updMktCode -ne 0) { throw "注册或刷新本地插件市场 tiangong-local 失败（add=$addCode, update=$updMktCode）" }
} else {
  [void](Invoke-NativeCommand $exe @('plugin', 'marketplace', 'update', 'tiangong-local'))
}

Write-Host '[tiangong-claude] 正在安装/更新并启用 tiangong-guard@tiangong-local...'
$instCode = Invoke-NativeCommand $exe @('plugin', 'install', 'tiangong-guard@tiangong-local', '--scope', 'user')
if ($instCode -ne 0) {
  $updCode = Invoke-NativeCommand $exe @('plugin', 'update', 'tiangong-guard@tiangong-local')
  if ($updCode -ne 0) { throw "安装或更新 tiangong-guard@tiangong-local 失败（install=$instCode, update=$updCode）" }
}
$enCode = Invoke-NativeCommand $exe @('plugin', 'enable', 'tiangong-guard@tiangong-local')
if ($enCode -ne 0) { throw "启用 tiangong-guard@tiangong-local 失败（退出码 $enCode）" }

Write-Host "[tiangong-claude] 安装完成（v$($pluginMeta.version)）。请重启 Claude 桌面端或开启新会话使其生效（未改动 ~/.claude/CLAUDE.md）。"
