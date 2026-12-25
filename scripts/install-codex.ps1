<#
.SYNOPSIS
  天工（TianGong Guard）OpenAI Codex 桌面端一键幂等安装、更新与卸载脚本
.DESCRIPTION
  1. 将自包含运行时（codex-hook.mjs + 5 个确定性静态/选测/对标 CLI）部署到 ~/.tiangong/adapters/codex/
  2. 将 tiangong-ui-craft、tiangong-review、tiangong-test-craft、tiangong-skill-craft 与 tiangong-repo-watch 技能部署到 ~/.codex/skills/
  3. 幂等更新 ~/.codex/AGENTS.md 托管块（保留用户原有内容，首次修改前自动备份）
  4. 幂等合并 5 类天工钩子进 ~/.codex/hooks.json（保留用户其他钩子，JSON 严格无 BOM）
  - 支持 -Uninstall 干净移除所有天工条目与文件，不伤用户其他配置。
#>
param(
  [string]$CodexHome = '',
  [string]$TiangongHome = '',
  [string]$SourceDir = '',
  [switch]$SkipBuild,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$SourceBundleDir = if ($SourceDir) { $SourceDir } else { Join-Path $RepoRoot 'dist\targets\codex-bundle' }
$ResolvedCodexHome = if ($CodexHome) { $CodexHome } elseif ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$ResolvedTiangongHome = if ($TiangongHome) { $TiangongHome } elseif ($env:TIANGONG_HOME) { $env:TIANGONG_HOME } else { Join-Path $env:USERPROFILE '.tiangong' }
$RuntimeDir = Join-Path $ResolvedTiangongHome 'adapters\codex'
$SkillsRoot = Join-Path $ResolvedCodexHome 'skills'
$AgentsMdPath = Join-Path $ResolvedCodexHome 'AGENTS.md'
$HooksJsonPath = Join-Path $ResolvedCodexHome 'hooks.json'
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$StartMarker = '<!-- TIANGONG-GUARD:START -->'
$EndMarker = '<!-- TIANGONG-GUARD:END -->'

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Copy-DirectoryClean([string]$Src, [string]$Dst) {
  if (Test-Path $Dst) {
    Remove-Item -LiteralPath $Dst -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path $Dst | Out-Null
  Copy-Item -Path (Join-Path $Src '*') -Destination $Dst -Recurse -Force
}

function Backup-Once([string]$FilePath) {
  if (-not (Test-Path $FilePath)) { return }
  $bakPath = "$FilePath.tiangong.bak"
  if (-not (Test-Path $bakPath)) {
    Copy-Item -LiteralPath $FilePath -Destination $bakPath -Force
  }
}

function Update-AgentsManagedBlock([string]$FilePath, [string]$BlockContent, [bool]$RemoveOnly) {
  $existing = if (Test-Path $FilePath) { [System.IO.File]::ReadAllText($FilePath, $Utf8NoBom).TrimStart([char]0xFEFF) } else { '' }
  $lines = if ($existing -eq '') { @() } else { $existing -split "`r?`n" }
  $kept = [System.Collections.Generic.List[string]]::new()
  $pendingBlock = [System.Collections.Generic.List[string]]::new()
  $inside = $false
  foreach ($line in $lines) {
    if (-not $inside -and $line.Trim() -eq $StartMarker) {
      $inside = $true
      $pendingBlock.Clear()
      [void]$pendingBlock.Add($line)
      continue
    }
    if ($inside) {
      if ($line.Trim() -eq $EndMarker) {
        $inside = $false
        $pendingBlock.Clear()
      } else {
        [void]$pendingBlock.Add($line)
      }
      continue
    }
    [void]$kept.Add($line)
  }
  # 存在未闭合的 START 标记时保留原行，避免误删标记之后的全部用户内容
  if ($inside -and $pendingBlock.Count -gt 0) {
    foreach ($pLine in $pendingBlock) {
      [void]$kept.Add($pLine)
    }
  }
  while ($kept.Count -gt 0 -and $kept[$kept.Count - 1].Trim() -eq '') {
    $kept.RemoveAt($kept.Count - 1)
  }
  $stripped = ($kept.ToArray() -join "`n")

  if ($RemoveOnly) {
    if (Test-Path $FilePath) {
      $final = if ($stripped) { $stripped + "`n" } else { '' }
      Write-Utf8NoBom $FilePath $final
    }
    return
  }

  Backup-Once $FilePath
  $cleanBlock = ($BlockContent -replace "`r`n", "`n").Trim()
  $combined = if ($stripped) { "$stripped`n`n$cleanBlock`n" } else { "$cleanBlock`n" }
  Write-Utf8NoBom $FilePath $combined
}

function Strip-TianGongHooksFromEntry($Entry) {
  if ($null -eq $Entry) { return $null }
  $hooksProp = $Entry.PSObject.Properties['hooks']
  if ($null -eq $hooksProp -or $null -eq $hooksProp.Value) { return $Entry }
  $remaining = [System.Collections.Generic.List[object]]::new()
  $removedAny = $false
  foreach ($h in @($hooksProp.Value)) {
    if ($null -eq $h) { continue }
    $cmdProp = $h.PSObject.Properties['command']
    if ($null -ne $cmdProp -and $null -ne $cmdProp.Value -and ([string]$cmdProp.Value) -match 'codex-hook\.mjs') {
      $removedAny = $true
      continue
    }
    [void]$remaining.Add($h)
  }
  if (-not $removedAny) { return $Entry }
  if ($remaining.Count -eq 0) { return $null }
  $cloned = [ordered]@{}
  foreach ($prop in $Entry.PSObject.Properties) {
    if ($prop.Name -eq 'hooks') {
      $cloned['hooks'] = $remaining.ToArray()
    } else {
      $cloned[$prop.Name] = $prop.Value
    }
  }
  return [PSCustomObject]$cloned
}

function Merge-CodexHooksJson([string]$FilePath, [string]$TemplatePath, [string]$RuntimePosix, [bool]$RemoveOnly) {
  $doc = [ordered]@{}
  $hooksMap = [ordered]@{}
  if (Test-Path $FilePath) {
    $raw = [System.IO.File]::ReadAllText($FilePath, $Utf8NoBom).TrimStart([char]0xFEFF)
    if ($raw.Trim()) {
      $parsed = $raw | ConvertFrom-Json
      if ($null -ne $parsed) {
        foreach ($topProp in $parsed.PSObject.Properties) {
          if ($topProp.Name -ne 'hooks') {
            $doc[$topProp.Name] = $topProp.Value
          }
        }
        $parsedHooksProp = $parsed.PSObject.Properties['hooks']
        if ($null -ne $parsedHooksProp -and $null -ne $parsedHooksProp.Value) {
          foreach ($prop in $parsedHooksProp.Value.PSObject.Properties) {
            $kept = [System.Collections.Generic.List[object]]::new()
            foreach ($entry in @($prop.Value)) {
              $cleaned = Strip-TianGongHooksFromEntry $entry
              if ($null -ne $cleaned) {
                [void]$kept.Add($cleaned)
              }
            }
            if ($kept.Count -gt 0) {
              $hooksMap[$prop.Name] = $kept.ToArray()
            }
          }
        }
      }
    }
  }
  $doc['hooks'] = $hooksMap

  if (-not $RemoveOnly) {
    Backup-Once $FilePath
    $tplRaw = ([System.IO.File]::ReadAllText($TemplatePath, $Utf8NoBom)).Replace('{{TIANGONG_CODEX_ROOT}}', $RuntimePosix)
    $tpl = $tplRaw | ConvertFrom-Json
    foreach ($prop in $tpl.hooks.PSObject.Properties) {
      $merged = [System.Collections.Generic.List[object]]::new()
      if ($doc.hooks.Contains($prop.Name)) {
        foreach ($item in @($doc.hooks[$prop.Name])) {
          [void]$merged.Add($item)
        }
      }
      foreach ($item in @($prop.Value)) {
        [void]$merged.Add($item)
      }
      $doc.hooks[$prop.Name] = $merged.ToArray()
    }
  }

  if ($RemoveOnly -and -not (Test-Path $FilePath)) { return }
  Write-Utf8NoBom $FilePath (($doc | ConvertTo-Json -Depth 12) + "`n")
}

if ($Uninstall) {
  Update-AgentsManagedBlock $AgentsMdPath '' $true
  Merge-CodexHooksJson $HooksJsonPath '' '' $true
  foreach ($skillName in @('tiangong-ui-craft', 'tiangong-review', 'tiangong-test-craft', 'tiangong-skill-craft', 'tiangong-repo-watch')) {
    $p = Join-Path $SkillsRoot $skillName
    if (Test-Path $p) { Remove-Item -LiteralPath $p -Recurse -Force }
  }
  if (Test-Path $RuntimeDir) {
    Remove-Item -LiteralPath $RuntimeDir -Recurse -Force
  }
  Write-Host '[tiangong-codex] 已完成卸载与清理（用户原有 AGENTS.md 内容与其他钩子已保留）。'
  exit 0
}

if (-not $SkipBuild) {
  Write-Host '[tiangong-codex] 正在构建跨宿主双端产物...'
  Push-Location $RepoRoot
  try {
    & node (Join-Path $RepoRoot 'scripts\build-targets.mjs')
    if ($LASTEXITCODE -ne 0) { throw "构建跨宿主产物失败（退出码 $LASTEXITCODE）" }
  } finally {
    Pop-Location
  }
}

if (-not (Test-Path (Join-Path $SourceBundleDir 'dist\codex-hook.mjs'))) {
  throw "未找到已构建的 Codex 产物目录：$SourceBundleDir（请先运行 npm run build:targets）"
}

$manifest = Get-Content -LiteralPath (Join-Path $SourceBundleDir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json

# 1. 部署自包含运行时与 CLI
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
Copy-DirectoryClean (Join-Path $SourceBundleDir 'dist') (Join-Path $RuntimeDir 'dist')
Copy-DirectoryClean (Join-Path $SourceBundleDir 'rules') (Join-Path $RuntimeDir 'rules')
Copy-Item -LiteralPath (Join-Path $SourceBundleDir 'manifest.json') -Destination (Join-Path $RuntimeDir 'manifest.json') -Force

# 2. 部署跨宿主技能至 ~/.codex/skills/（并替换自定义运行时路径）
$runtimePosix = ($RuntimeDir -replace '\\', '/')
New-Item -ItemType Directory -Force -Path $SkillsRoot | Out-Null
foreach ($skillName in @('tiangong-ui-craft', 'tiangong-review', 'tiangong-test-craft', 'tiangong-skill-craft', 'tiangong-repo-watch')) {
  $dstSkill = Join-Path $SkillsRoot $skillName
  Copy-DirectoryClean (Join-Path $SourceBundleDir "skills\$skillName") $dstSkill
  $skillMd = Join-Path $dstSkill 'SKILL.md'
  if (Test-Path $skillMd) {
    $rawMd = [System.IO.File]::ReadAllText($skillMd, $Utf8NoBom)
    $updatedMd = $rawMd.Replace('~/.tiangong/adapters/codex', $runtimePosix)
    Write-Utf8NoBom $skillMd $updatedMd
  }
}

# 3. 幂等更新 ~/.codex/AGENTS.md 托管块
$agentsBlock = [System.IO.File]::ReadAllText((Join-Path $SourceBundleDir 'rules\agents-block.md'), $Utf8NoBom)
Update-AgentsManagedBlock $AgentsMdPath $agentsBlock $false

# 4. 幂等合并 ~/.codex/hooks.json
Merge-CodexHooksJson $HooksJsonPath (Join-Path $SourceBundleDir 'hooks-template.json') $runtimePosix $false

Write-Host "[tiangong-codex] 安装完成（v$($manifest.version)）："
Write-Host "  - 运行时与 CLI：$RuntimeDir"
Write-Host "  - 技能目录：$SkillsRoot\tiangong-ui-craft, tiangong-review, tiangong-test-craft, tiangong-skill-craft, tiangong-repo-watch"
Write-Host "  - 全局约束托管块：$AgentsMdPath"
Write-Host "  - 钩子配置：$HooksJsonPath"
Write-Host '[tiangong-codex] 提示：请重启 Codex 桌面端或开启新会话；若首次弹窗提示信任新钩子，同意信任 tiangong-guard 一次即可永久生效。'
