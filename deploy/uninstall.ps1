#Requires -Version 5.1
<#
.SYNOPSIS
  卸载本机当前用户安装的 Synaptex（停止服务并移除安装目录）。

.DESCRIPTION
  默认保留数据目录（配置、DPAPI 密钥、索引）与更新备份；-PurgeData 才删除数据目录。
  退出码：0 成功；1 失败。

.PARAMETER PurgeData
  同时删除数据目录（默认 %APPDATA%\Synaptex，或 SYNAPTEX_HOME/-DataDir 指定目录）。

.PARAMETER DataDir
  实际数据目录；缺省按 SYNAPTEX_HOME > %APPDATA%\Synaptex。
#>
[CmdletBinding()]
param(
    [string]$InstallDir,
    [string]$DataDir,
    [switch]$PurgeData
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$deployRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $deployRoot 'deploy-common.ps1')

function Invoke-SynaptexUninstallMain {
    [CmdletBinding()]
    param(
        [string]$InstallDir,
        [string]$DataDir,
        [switch]$PurgeData
    )

    try {
        $target = Resolve-SynaptexInstallDir -InstallDir $InstallDir
        $marker = Get-SynaptexInstallMarker -InstallDir $target
        $dataFull = Resolve-SynaptexDataDir -DataDir $DataDir
        Assert-SynaptexLayout $target $dataFull -RequireDataOwner:$PurgeData
        Write-Host ('卸载 Synaptex ' + $marker.Version + '：' + $target)

        $state = Stop-SynaptexInstalledRuntime -InstallDir $target -DataDir $dataFull
        if ($state.WasRunning) {
            Write-Host ('已停止运行中的 Synaptex：服务 PID [' + ($state.ServicePids -join ',') + ']')
        } else {
            Write-Host '未发现运行中的 Synaptex 服务。'
        }

        Remove-SynaptexOwnedInstallDir -InstallDir $target
        if ($PurgeData) {
            Assert-SynaptexLayout $target $dataFull -RequireDataOwner
            if (Test-Path -LiteralPath $dataFull) {
                Assert-SynaptexNotDriveRoot -Path $dataFull -Label '数据目录'
                Write-Host ('删除数据目录（-PurgeData）：' + $dataFull)
                Remove-Item -LiteralPath $dataFull -Recurse -Force -ErrorAction Stop
            } else {
                Write-Host ('数据目录不存在，无需删除：' + $dataFull)
            }
        } else {
            Write-Host ('已保留数据目录：' + $dataFull + '（需要清理时加 -PurgeData 重新运行卸载）')
        }
        Write-Host ('更新备份不会自动删除；如需清理请手工检查：' +
            (Join-Path ([System.IO.Path]::GetDirectoryName($target)) ([System.IO.Path]::GetFileName($target) + '.backups')))
        return 0
    } catch {
        Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
        return 1
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    exit (Invoke-SynaptexUninstallMain -InstallDir $InstallDir -DataDir $DataDir -PurgeData:$PurgeData)
}
