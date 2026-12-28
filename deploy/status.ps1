#Requires -Version 5.1
<#
.SYNOPSIS
  只读查看 Synaptex 本地安装状态（版本、文件布局、快捷方式归属、运行态）。

.DESCRIPTION
  不写文件、不发停服请求、不改快捷方式。退出码：0 已安装且可查看；1 未安装或标记损坏。
#>
[CmdletBinding()]
param(
    [string]$InstallDir,
    [string]$StartMenuDir,
    [string]$StartupDir,
    [string]$DesktopDir
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $deployRoot 'deploy-common.ps1')

function Invoke-SynaptexStatusMain {
    [CmdletBinding()]
    param(
        [string]$InstallDir,
        [string]$StartMenuDir,
        [string]$StartupDir,
        [string]$DesktopDir
    )

    try {
        $target = Resolve-SynaptexInstallDir -InstallDir $InstallDir
        $marker = Get-SynaptexInstallMarker -InstallDir $target
        $paths = Get-SynaptexInstallPaths -InstallDir $target
        Write-Host ('Synaptex 已安装：' + $marker.Version)
        Write-Host ('  安装目录：' + $target)
        Write-Host ('  安装时间：' + $marker.InstalledAt + '（' + $marker.InstalledBy + '）')
        Write-Host ('  发布包：' + $marker.PackageFile + ' / SHA-256 ' + $marker.PackageSha256)
        try {
            $layoutVersion = Test-SynaptexPackageRoot -PackageRoot $paths.PackageRoot
            Write-Host ('  文件布局：完整（@synaptex/cli ' + $layoutVersion + '）')
        } catch {
            Write-Host ('  文件布局：异常 —— ' + $_.Exception.Message) -ForegroundColor Yellow
        }
        Write-Host '  快捷方式：'
        $kinds = @(
            @{ Kind = 'StartMenu'; Dir = $StartMenuDir },
            @{ Kind = 'Desktop'; Dir = $DesktopDir },
            @{ Kind = 'Startup'; Dir = $StartupDir }
        )
        foreach ($item in $kinds) {
            $dir = Resolve-SynaptexShortcutDir -Path $item.Dir -Kind $item.Kind
            $shortcutPath = Get-SynaptexShortcutPath -Kind $item.Kind -Dir $dir
            if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
                Write-Host ('    ' + $item.Kind + '：不存在（' + $shortcutPath + '）')
            } elseif (Test-SynaptexShortcutOwned -ShortcutPath $shortcutPath -TargetPath $paths.TrayExe) {
                Write-Host ('    ' + $item.Kind + '：指向本安装（' + $shortcutPath + '）')
            } else {
                Write-Host ('    ' + $item.Kind + '：存在但不属于本安装（不会删除；' + $shortcutPath + '）') -ForegroundColor Yellow
            }
        }

        $dataDir = Resolve-SynaptexDataDir -DataDir $null
        Write-Host ('  数据目录：' + $dataDir)
        $lock = Get-SynaptexLockInfo -DataDir $dataDir
        $running = $false
        if ($null -ne $lock) {
            if ($null -ne (Get-Process -Id $lock.Pid -ErrorAction SilentlyContinue)) {
                $running = $true
                Write-Host ('  服务：运行中（PID ' + $lock.Pid + '，' + $lock.Url + '）')
            }
        }
        if (-not $running) { Write-Host '  服务：未运行（或锁文件属于旧 PID）' }
        $tray = @(Get-SynaptexTrayProcesses -InstallDir $target)
        if ($tray.Count -gt 0) {
            Write-Host ('  托盘宿主：运行中（PID ' + (($tray | ForEach-Object { [string]$_.ProcessId }) -join ',') + '）')
        } else {
            Write-Host '  托盘宿主：未运行'
        }
        $backupRoot = Join-Path ([System.IO.Path]::GetDirectoryName($target)) ([System.IO.Path]::GetFileName($target) + '.backups')
        if (Test-Path -LiteralPath $backupRoot -PathType Container) {
            Write-Host ('  历史更新备份（不会再创建）：' + $backupRoot)
        }
        return 0
    } catch {
        Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
        return 1
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-SynaptexStatusMain -InstallDir $InstallDir -StartMenuDir $StartMenuDir `
        -StartupDir $StartupDir -DesktopDir $DesktopDir)
}
