#Requires -Version 5.1
<#
.SYNOPSIS
  原位更新当前用户安装，不创建安装或数据备份。
.DESCRIPTION
  预检通过后停止运行中的 Synaptex，原位替换当前安装并放入新版本。
  失败只报告错误，不自动恢复旧版本。更新前如需副本请由操作者单独备份。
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
  param([Parameter(Mandatory = $true)][string]$Package,[string]$InstallDir,[string]$DataDir)
  $stageDir = $null
  $workDir = $null
  $parent = $null
  try {
    $packageFull = Assert-SynaptexAbsolutePath -Path $Package -Label '发布包'
    if (-not (Test-Path -LiteralPath $packageFull -PathType Leaf)) { throw ('找不到发布包文件：' + $packageFull) }
    $target = Resolve-SynaptexInstallDir -InstallDir $InstallDir
    $marker = Get-SynaptexInstallMarker -InstallDir $target
    $oldVersion = $marker.Version
    $dataFull = Resolve-SynaptexDataDir -DataDir $DataDir
    Assert-SynaptexLayout $target $dataFull -RequireDataOwner
    $node = Find-SynaptexNodeRuntime
    $npm = Find-SynaptexNpmCommand
    $parent = [IO.Path]::GetDirectoryName($target)
    $leaf = [IO.Path]::GetFileName($target)
    if ([string]::IsNullOrWhiteSpace($parent) -or [string]::IsNullOrWhiteSpace($leaf)) { throw '无法解析安装目录' }
    [void][IO.Directory]::CreateDirectory($parent)
    $token = [Guid]::NewGuid().ToString('N').Substring(0,8)
    $stageDir = Join-Path $parent ('.synaptex-staging-' + $leaf + '-' + $token)
    $workDir = Join-Path $parent ('.synaptex-work-' + $leaf + '-' + $token)
    [void][IO.Directory]::CreateDirectory($stageDir)
    $stage = Initialize-SynaptexStage -PackagePath $packageFull -StageDir $stageDir -NpmCmd $npm -InstalledBy 'deploy/update.ps1'
    if ($stage.Version -ieq $oldVersion) { throw ('待更新包版本 ' + $stage.Version + ' 与当前安装相同，无需更新。') }
    [void][IO.Directory]::CreateDirectory($workDir)
    [void](Test-SynaptexRuntimeHealth -PackageRoot $stage.PackageRoot -NodeExe $node.Path -DataDir (Join-Path $workDir 'verify-home'))
    Write-Host ('新版本预检通过：' + $oldVersion + ' → ' + $stage.Version + '；本次更新不创建备份。')
    $stopState = Stop-SynaptexInstalledRuntime -InstallDir $target -DataDir $dataFull
    if ($stopState.WasRunning) { Write-Host '已停止运行中的 Synaptex。' } else { Write-Host '未发现运行中的 Synaptex。' }
    Remove-SynaptexOwnedInstallDir -InstallDir $target
    Move-SynaptexStage -StageDir $stageDir -InstallDir $target
    $stageDir = $null
    [void](Test-SynaptexRuntimeHealth -PackageRoot (Join-Path $target 'node_modules\@synaptex\cli') -NodeExe $node.Path -DataDir $dataFull)
    if ($stopState.WasTrayRunning) {
        [void](Start-SynaptexTrayHost -InstallDir $target)
        Write-Host '更新后已重新启动托盘宿主。'
    }
    Write-Host ('Synaptex 已更新：' + $oldVersion + ' → ' + $stage.Version)
    Write-Host '此次更新没有创建安装或数据备份。'
    return 0
  } catch {
    Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red
    return 1
  } finally {
    foreach ($path in @($stageDir,$workDir)) {
      if ($null -ne $path -and (Test-Path -LiteralPath $path)) {
        try { Remove-SynaptexStagingDir -Path $path -ExpectedParent $parent } catch {
          Write-Host ('清理临时目录失败：' + $path) -ForegroundColor Yellow
        }
      }
    }
  }
}
if ($MyInvocation.InvocationName -ne '.') {
  try { exit (Invoke-SynaptexUpdateMain -Package $Package -InstallDir $InstallDir -DataDir $DataDir) }
  catch { Write-Host ('错误：' + $_.Exception.Message) -ForegroundColor Red; exit 1 }
}
