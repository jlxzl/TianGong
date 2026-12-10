param(
    [string]$TargetDir = '',
    [string]$DataDir = '',
    [switch]$KeepSettings,
    [switch]$PurgeData,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

$UserHome = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $env:USERPROFILE
} elseif (-not [string]::IsNullOrWhiteSpace($HOME)) {
    $HOME
} else {
    [Environment]::GetFolderPath('UserProfile')
}

$DefaultTargetDir = Join-Path $UserHome '.gemini\config\plugins\tiangong'
$DefaultDataDir = Join-Path $UserHome '.gemini\antigravity\plugin_data\tiangong'

$TargetDirExplicit = $PSBoundParameters.ContainsKey('TargetDir')
$DataDirExplicit = $PSBoundParameters.ContainsKey('DataDir')

if ($TargetDirExplicit) {
    if ([string]::IsNullOrWhiteSpace($TargetDir)) {
        throw '[天工] 错误：-TargetDir 不能为空。'
    }
    $TargetDir = $TargetDir.Trim()
} else {
    $TargetDir = $DefaultTargetDir
}

if ($DataDirExplicit) {
    if ([string]::IsNullOrWhiteSpace($DataDir)) {
        throw '[天工] 错误：-DataDir 不能为空。'
    }
    $DataDir = $DataDir.Trim()
} else {
    $DataDir = if (-not [string]::IsNullOrWhiteSpace($env:PLUGIN_DATA)) {
        $env:PLUGIN_DATA.Trim()
    } else {
        $DefaultDataDir
    }
}

if ($KeepSettings -and $PurgeData) {
    throw '[天工] 错误：-KeepSettings 与 -PurgeData 不能同时指定（默认卸载已保留用户数据）。'
}

function Get-NormalizedFullPath {
    param([string]$InputPath)
    $full = [System.IO.Path]::GetFullPath($InputPath.Trim())
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full -ieq $root) {
        return $full
    }
    return $full.TrimEnd('\', '/')
}

function Test-IsAncestorOrSamePath {
    param(
        [string]$CandidateNorm,
        [string]$ProtectedNorm
    )
    if ([string]::IsNullOrWhiteSpace($CandidateNorm) -or [string]::IsNullOrWhiteSpace($ProtectedNorm)) {
        return $false
    }
    if ($CandidateNorm -ieq $ProtectedNorm) {
        return $true
    }
    $prefixSlash = $CandidateNorm.TrimEnd('\', '/') + '\'
    $prefixFwd = $CandidateNorm.TrimEnd('\', '/') + '/'
    return $ProtectedNorm.StartsWith($prefixSlash, [System.StringComparison]::OrdinalIgnoreCase) -or
           $ProtectedNorm.StartsWith($prefixFwd, [System.StringComparison]::OrdinalIgnoreCase)
}

function Assert-SafeRemovalPath {
    param(
        [string]$RawPath,
        [string]$RoleLabel,
        [string]$DefaultAllowedNorm,
        [bool]$AllowPluginManifestMatch
    )

    if ([string]::IsNullOrWhiteSpace($RawPath)) {
        throw "[天工] 安全拦截：$RoleLabel 路径不能为空。"
    }

    $fullNorm = Get-NormalizedFullPath $RawPath
    $root = [System.IO.Path]::GetPathRoot($fullNorm)
    $rootNorm = $root.TrimEnd('\', '/')

    if ([string]::IsNullOrWhiteSpace($fullNorm) -or $fullNorm -ieq $root -or $fullNorm -ieq $rootNorm) {
        throw "[天工] 安全拦截：禁止删除根目录（$RoleLabel）：$fullNorm"
    }

    if ($fullNorm -match '^\\\\[^\\]+\\[^\\]+$') {
        throw "[天工] 安全拦截：禁止删除网络共享根目录（$RoleLabel）：$fullNorm"
    }

    $homeNorm = Get-NormalizedFullPath $UserHome
    if (Test-IsAncestorOrSamePath -CandidateNorm $fullNorm -ProtectedNorm $homeNorm) {
        throw "[天工] 安全拦截：禁止删除用户主目录或其父目录（$RoleLabel）：$fullNorm"
    }

    $repoNorm = Get-NormalizedFullPath $RepoRoot
    if ((Test-IsAncestorOrSamePath -CandidateNorm $fullNorm -ProtectedNorm $repoNorm) -or
        (Test-IsAncestorOrSamePath -CandidateNorm $repoNorm -ProtectedNorm $fullNorm)) {
        throw "[天工] 安全拦截：禁止删除天工源码仓库目录（$RoleLabel）：$fullNorm"
    }

    if (Test-Path -LiteralPath (Join-Path $fullNorm '.git')) {
        throw "[天工] 安全拦截：目标包含 .git 版本库，拒绝删除（$RoleLabel）：$fullNorm"
    }

    foreach ($sysEnv in @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:TEMP, $env:TMP)) {
        if (-not [string]::IsNullOrWhiteSpace($sysEnv)) {
            $sysNorm = Get-NormalizedFullPath $sysEnv
            if (Test-IsAncestorOrSamePath -CandidateNorm $fullNorm -ProtectedNorm $sysNorm) {
                throw "[天工] 安全拦截：禁止删除系统目录或临时根目录（$RoleLabel）：$fullNorm"
            }
        }
    }

    $relFromRoot = $fullNorm.Substring($rootNorm.Length).TrimStart('\', '/')
    $segments = @($relFromRoot -split '[\\/]+' | Where-Object { $_ -ne '' })
    if ($segments.Count -lt 2) {
        throw "[天工] 安全拦截：路径层级过浅，拒绝删除（$RoleLabel）：$fullNorm"
    }

    if (Test-Path -LiteralPath $fullNorm) {
        $item = Get-Item -LiteralPath $fullNorm -Force
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            throw "[天工] 安全拦截：拒绝递归删除符号链接或目录联接点（$RoleLabel）：$fullNorm"
        }
    }

    $leaf = $segments[$segments.Count - 1]
    $hasTiangongSegment = ($segments | Where-Object { $_ -ieq 'tiangong' }).Count -gt 0
    $leafMatchesTiangong = $leaf -imatch '(?:^|[_-])tiangong(?:$|[_-])'
    $matchesDefault = $fullNorm -ieq $DefaultAllowedNorm

    $matchesManifest = $false
    if ($AllowPluginManifestMatch) {
        $manifestPath = Join-Path $fullNorm 'plugin.json'
        if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
            try {
                $manifestText = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) -replace '^\uFEFF', ''
                $manifestObj = $manifestText | ConvertFrom-Json
                if ($manifestObj -is [System.Management.Automation.PSCustomObject] -and $manifestObj.name -ceq 'tiangong') {
                    $matchesManifest = $true
                }
            } catch {
                # 忽略损坏清单
            }
        }
    }

    if (-not ($hasTiangongSegment -or $leafMatchesTiangong -or $matchesDefault -or $matchesManifest)) {
        throw "[天工] 安全拦截：目标路径未包含 tiangong 目录段且未匹配天工插件目录（$RoleLabel）：$fullNorm"
    }

    return $fullNorm
}

$DefaultTargetNorm = Get-NormalizedFullPath $DefaultTargetDir
$DefaultDataNorm = Get-NormalizedFullPath $DefaultDataDir

$TargetNorm = Assert-SafeRemovalPath -RawPath $TargetDir -RoleLabel '插件安装目录' -DefaultAllowedNorm $DefaultTargetNorm -AllowPluginManifestMatch $true
$ShouldPurgeData = [bool]($PurgeData -and (-not $KeepSettings))
$DataNorm = Get-NormalizedFullPath $DataDir
if ($ShouldPurgeData) {
    $DataNorm = Assert-SafeRemovalPath -RawPath $DataDir -RoleLabel '用户数据目录' -DefaultAllowedNorm $DefaultDataNorm -AllowPluginManifestMatch $false
}
if ((-not $ShouldPurgeData) -and (Test-IsAncestorOrSamePath -CandidateNorm $TargetNorm -ProtectedNorm $DataNorm)) {
    throw "[天工] 安全拦截：目标插件目录包含用户数据目录（$DataNorm），保留数据模式下拒绝删除（如需删除请显式传 -PurgeData）：$TargetNorm"
}

$IsInteractive = $false
try {
    $IsInteractive = [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
} catch {
    $IsInteractive = $false
}

if ((-not $Force) -and $IsInteractive) {
    $confirmMsg = if ($ShouldPurgeData) {
        "[天工] 确认卸载插件目录 $TargetNorm 并彻底清除用户数据 $DataNorm？[y/N]"
    } else {
        "[天工] 确认卸载插件目录 $TargetNorm（用户数据 $DataNorm 将保留）？[y/N]"
    }
    $reply = Read-Host -Prompt $confirmMsg
    if ($reply -notmatch '^(?i)(y|yes)$') {
        Write-Host '[天工] 已取消卸载。'
        exit 0
    }
}

# 卸载前优雅停止运行中的 Sidecar（仅当目标对应当前数据目录时，全部 Fail-Open）
$ShouldProbeRuntime = $DataDirExplicit -or (-not [string]::IsNullOrWhiteSpace($env:PLUGIN_DATA)) -or ($TargetNorm -ieq $DefaultTargetNorm) -or $ShouldPurgeData
if ($ShouldProbeRuntime) {
    try {
        $runtimeDir = Join-Path $DataNorm 'runtime'
        if (Test-Path -LiteralPath $runtimeDir -PathType Container) {
            $rtFiles = Get-ChildItem -LiteralPath $runtimeDir -Filter '*.json' -File -ErrorAction SilentlyContinue
            $stoppedPids = @()
            foreach ($rtFile in $rtFiles) {
                try {
                    $rawText = [System.IO.File]::ReadAllText($rtFile.FullName, [System.Text.Encoding]::UTF8)
                    $cleanText = $rawText -replace '^\uFEFF', ''
                    if ([string]::IsNullOrWhiteSpace($cleanText)) { continue }
                    $rec = $cleanText | ConvertFrom-Json
                    if (-not ($rec -is [System.Management.Automation.PSCustomObject])) { continue }
                    if (-not ($rec.id -is [string]) -or $rec.id -cne 'tiangong-bridge') { continue }

                    $recPid = 0
                    $recPort = 0
                    if (-not ($rec.pid -is [int] -or $rec.pid -is [long])) { continue }
                    if (-not [int]::TryParse([string]$rec.pid, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPid) -or $recPid -le 0) { continue }
                    if (-not ($rec.port -is [int] -or $rec.port -is [long])) { continue }
                    if (-not [int]::TryParse([string]$rec.port, [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$recPort) -or $recPort -lt 1 -or $recPort -gt 65535) { continue }
                    if (-not ($rec.token -is [string]) -or $rec.token -cnotmatch '\A[a-f0-9]{48}\z') { continue }

                    $proc = Get-Process -Id $recPid -ErrorAction SilentlyContinue
                    if ($null -eq $proc) { continue }

                    $stopHeaders = @{
                        'Authorization' = "Bearer $($rec.token)"
                        'Accept' = 'application/json'
                        'Content-Type' = 'application/json'
                    }
                    $stopUri = "http://127.0.0.1:$recPort/runtime/stop"
                    $stopRes = Invoke-RestMethod -Uri $stopUri -Method Post -Headers $stopHeaders -Body '{}' -TimeoutSec 3 -UseBasicParsing
                    if ($stopRes -is [System.Management.Automation.PSCustomObject] -and $stopRes.ok -eq $true -and $stopRes.stopping -eq $true) {
                        $stoppedPids += $recPid
                    }
                } catch {
                    # Fail-Open：忽略离线、超时或损坏记录
                }
            }
            if ($stoppedPids.Count -gt 0) {
                Write-Host "[天工] 已通知运行中的 Sidecar 优雅退出（共 $($stoppedPids.Count) 个实例）。"
                for ($i = 0; $i -lt 20; $i += 1) {
                    $stillAlive = $false
                    foreach ($spid in $stoppedPids) {
                        if ($null -ne (Get-Process -Id $spid -ErrorAction SilentlyContinue)) {
                            $stillAlive = $true
                            break
                        }
                    }
                    if (-not $stillAlive) { break }
                    Start-Sleep -Milliseconds 100
                }
            }
        }
    } catch {
        # Fail-Open：停止 Sidecar 异常绝不阻断卸载流程
    }
}

if (Test-Path -LiteralPath $TargetNorm) {
    Remove-Item -LiteralPath $TargetNorm -Recurse -Force
    Write-Host "[天工] 已删除插件目录：$TargetNorm"
} else {
    Write-Host "[天工] 插件目录不存在，已跳过：$TargetNorm"
}

if ($ShouldPurgeData) {
    if (Test-Path -LiteralPath $DataNorm) {
        Remove-Item -LiteralPath $DataNorm -Recurse -Force
        Write-Host "[天工] 已清除用户数据目录：$DataNorm"
    } else {
        Write-Host "[天工] 用户数据目录不存在，已跳过：$DataNorm"
    }
} else {
    Write-Host "[天工] 已保留用户数据目录：$DataNorm"
}

Write-Host '[天工] 卸载完成。'
