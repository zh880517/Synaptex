#Requires -Version 5.1
<#
.SYNOPSIS
  用新的 Synaptex 发布包原地更新当前用户安装（停服 → 备份数据与旧安装 → 替换 → 实际数据健康检查 → 失败自动回滚）。

.DESCRIPTION
  退出码：0 更新成功；1 失败（若新版本替换后健康检查失败，自动恢复旧安装与更新前数据并保留备份）。

  备份位置：<InstallDir 的父目录>\<InstallDir 名>.backups\<时间>-<旧版本>-to-<新版本>\
    install\  旧安装目录（由旧目录原样移入）
    data\     更新前数据目录副本（若数据目录存在）
  成功后备份保留，便于人工回滚/取证；本工具不自动删除旧备份。

  安全边界：
  * 只停止命令行指向本安装托盘脚本的 PowerShell/wscript，以及命令行含 dist/src/server/main.js 的 node；
    停服前先确认能从数据目录的 synaptex.lock 读到服务地址；超时才强杀经 CIM 复核的旧 PID。
  * 回滚/清理目录前校验 synaptex-install.json；删除/恢复数据目录前拒绝磁盘根，且数据目录不得与安装目录重叠。
  * 不写注册表、不请求提权，不触碰本安装以外的服务与快捷方式。

.PARAMETER Package
  新版 npm pack 生成的 .tgz 路径。必填；版本必须与当前安装不同。

.PARAMETER InstallDir
  已有安装目录；缺省 %LOCALAPPDATA%\Programs\Synaptex。

.PARAMETER DataDir
  实际数据目录；缺省按 SYNAPTEX_HOME > %APPDATA%\Synaptex。运行中的托盘/服务使用自定义数据目录时必须传对。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Package,
    [string]$InstallDir,
    [string]$DataDir
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $deployRoot 'deploy-common.ps1')

function Invoke-SynaptexUpdateMain {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Package,
        [string]$InstallDir,
        [string]$DataDir
    )

    try {
        $packageFull = Assert-SynaptexAbsolutePath -Path $Package -Label '发布包'
        if (-not (Test-Path -LiteralPath $packageFull -PathType Leaf)) {
            throw ('找不到发布包文件：' + $packageFull)
        }
        $target = Resolve-SynaptexInstallDir -InstallDir $InstallDir
        $marker = Get-SynaptexInstallMarker -InstallDir $target
        $oldVersion = $marker.Version
        $dataFull = Resolve-SynaptexDataDir -DataDir $DataDir
        Assert-SynaptexLayout $target $dataFull -RequireDataOwner
        $node = Find-SynaptexNodeRuntime
        $npm = Find-SynaptexNpmCommand

        $parent = [System.IO.Path]::GetDirectoryName($target)
        $leaf = [System.IO.Path]::GetFileName($target)
        if ([string]::IsNullOrWhiteSpace($parent) -or [string]::IsNullOrWhiteSpace($leaf)) {
            throw ('无法解析安装目录的父目录/名称：' + $target)
        }
        [void][System.IO.Directory]::CreateDirectory($parent)
        $token = [Guid]::NewGuid().ToString('N').Substring(0, 8)
        $stageDir = Join-Path $parent ('.synaptex-staging-' + $leaf + '-' + $token)
        $workDir = Join-Path $parent ('.synaptex-work-' + $leaf + '-' + $token)
        $backupRoot = Join-Path $parent ($leaf + '.backups')
        $backupDir = $null
        $backupData = $null
        $oldInstallBackup = $null
        $newVersion = $null
        $dataCreated = $false
        $stageCreated = $false
        $workCreated = $false
        $dataExisted = $false
        $oldMoved = $false
        $newSwapped = $false
        $stopState = $null

        try {
            [void](New-Item -ItemType Directory -Path $stageDir -ErrorAction Stop)
            $stageCreated = $true
            $stage = Initialize-SynaptexStage -PackagePath $packageFull -StageDir $stageDir -NpmCmd $npm -InstalledBy 'deploy/update.ps1'
            $newVersion = $stage.Version
            if ($newVersion -ieq $oldVersion) {
                throw ('待更新包版本 ' + $newVersion + ' 与当前安装相同，无需更新。')
            }
            Write-Host ('更新准备：' + $oldVersion + ' → ' + $newVersion + '（staging 预检）')
            [void](New-Item -ItemType Directory -Path $workDir -ErrorAction Stop)
            $workCreated = $true
            $verifyHome = Join-Path $workDir 'verify-home'
            [void][System.IO.Directory]::CreateDirectory($verifyHome)
            [void](Test-SynaptexRuntimeHealth -PackageRoot $stage.PackageRoot -NodeExe $node.Path -DataDir $verifyHome)
            Write-Host '新版本预检通过（隔离数据目录）；准备停服与备份…'

            $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            $backupDir = Join-Path $backupRoot ($stamp + '-' + $oldVersion + '-to-' + $newVersion)
            $suffix = 1
            while (Test-Path -LiteralPath $backupDir) {
                $backupDir = Join-Path $backupRoot ($stamp + '-' + $oldVersion + '-to-' + $newVersion + '-' + $suffix)
                $suffix += 1
            }

            $stopState = Stop-SynaptexInstalledRuntime -InstallDir $target -DataDir $dataFull
            if ($stopState.WasRunning) {
                Write-Host ('已停止运行中的 Synaptex：托盘 PID [' + ($stopState.TrayPids -join ',') +
                    ']，服务 PID [' + ($stopState.ServicePids -join ',') + ']' +
                    $(if ($stopState.ForcedStop) { '（含超时强杀已核验 PID）' } else { '' }))
            } else {
                Write-Host '未发现运行中的托盘/服务，继续更新。'
            }

            [void][System.IO.Directory]::CreateDirectory($backupDir)
            $dataExisted = Test-Path -LiteralPath $dataFull -PathType Container
            if ($dataExisted) {
                $backupData = Join-Path $backupDir 'data'
                Write-Host ('备份数据目录：' + $dataFull + ' → ' + $backupData)
                try {
                    Copy-Item -LiteralPath $dataFull -Destination $backupData -Recurse -Force -ErrorAction Stop
                } catch {
                    throw ('备份数据目录失败（当前安装尚未改动）：' + $_.Exception.Message)
                }
            } else {
                Write-Host ('数据目录尚不存在，无需备份数据：' + $dataFull)
            }

            $oldInstallBackup = Join-Path $backupDir 'install'
            Write-Host ('备份当前安装：' + $target + ' → ' + $oldInstallBackup)
            Move-Item -LiteralPath $target -Destination $oldInstallBackup -ErrorAction Stop
            $oldMoved = $true

            try {
                Move-Item -LiteralPath $stageDir -Destination $target -ErrorAction Stop
                $newSwapped = $true
                $stageCreated = $false
                if (-not $dataExisted) {
                    [void](New-Item -ItemType Directory -Path $dataFull -ErrorAction Stop)
                    $dataCreated = $true
                }
                Write-Host '已替换安装目录；使用实际数据目录做启动健康检查…'
                [void](Test-SynaptexRuntimeHealth -PackageRoot (Join-Path $target 'node_modules\@synaptex\cli') -NodeExe $node.Path -DataDir $dataFull)
            } catch {
                $updateError = $_
                $rollbackErrors = @()
                try {
                    if ($newSwapped -and (Test-Path -LiteralPath $target)) {
                        Remove-SynaptexOwnedInstallDir -InstallDir $target
                    }
                } catch {
                    $rollbackErrors += ('移除失败的新安装: ' + $_.Exception.Message)
                }
                try {
                    if ($oldMoved -and (Test-Path -LiteralPath $oldInstallBackup) -and -not (Test-Path -LiteralPath $target)) {
                        Move-Item -LiteralPath $oldInstallBackup -Destination $target -ErrorAction Stop
                    }
                } catch {
                    $rollbackErrors += ('恢复旧安装目录: ' + $_.Exception.Message)
                }
                try {
                    if ($newSwapped -and $dataExisted -and $null -ne $backupData -and (Test-Path -LiteralPath $backupData -PathType Container)) {
                        Restore-SynaptexDataDir -DataDir $dataFull -BackupDataDir $backupData
                    } elseif ($dataCreated -and (Test-Path -LiteralPath $dataFull -PathType Container)) {
                        Assert-SynaptexNotDriveRoot -Path $dataFull -Label '数据目录'
                        Write-Host ('回滚：删除本次失败更新产生的数据目录：' + $dataFull)
                        Remove-Item -LiteralPath $dataFull -Recurse -Force -ErrorAction Stop
                    }
                } catch {
                    $rollbackErrors += ('恢复数据目录: ' + $_.Exception.Message)
                }
                if ($rollbackErrors.Count -gt 0) {
                    throw ('更新失败且回滚不完整。原错误：' + $updateError.Exception.Message +
                        '；回滚错误：' + ($rollbackErrors -join '；') + '；备份保留在 ' + $backupDir)
                }
                throw ('更新失败，已回滚到 ' + $oldVersion + '：' + $updateError.Exception.Message +
                    '；备份保留在 ' + $backupDir)
            }

            Write-Host ''
            Write-Host ('Synaptex 已更新：' + $oldVersion + ' → ' + $newVersion)
            Write-Host ('  安装目录：' + $target)
            Write-Host ('  备份（旧安装 + 更新前数据）：' + $backupDir)
            if ($null -ne $stopState -and $stopState.WasRunning) {
                Write-Host '  更新前运行中的托盘/服务已停止；请从开始菜单重新启动 Synaptex 使用新版本。'
            } else {
                Write-Host '  请从开始菜单启动 Synaptex。'
            }
            Write-Host '  失败回滚：健康检查失败时自动恢复旧安装与旧数据；成功后不自动回滚，可用备份手工恢复。'
            return 0
        } finally {
            if ($stageCreated -and (Test-Path -LiteralPath $stageDir)) {
                try { Remove-SynaptexStagingDir -Path $stageDir -ExpectedParent $parent } catch {
                    Write-Host ('清理 staging 失败（请手工检查 ' + $stageDir + '）：' + $_.Exception.Message) -ForegroundColor Yellow
                }
            }
            if ($workCreated -and (Test-Path -LiteralPath $workDir)) {
                try { Remove-SynaptexStagingDir -Path $workDir -ExpectedParent $parent } catch {
                    Write-Host ('清理工作目录失败（请手工检查 ' + $workDir + '）：' + $_.Exception.Message) -ForegroundColor Yellow
                }
            }
        }
    } catch {
        Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
        return 1
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-SynaptexUpdateMain -Package $Package -InstallDir $InstallDir -DataDir $DataDir)
}
